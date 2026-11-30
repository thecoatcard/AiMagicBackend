import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { MongoClient } from 'mongodb';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { getDb } = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({ getDb }));

import { listGatewayUsageEvents, summarizeGatewayUsage } from '../../src/db/gatewayUsageReads.js';
import { gatewayUsageRoutes } from '../../src/routes/gatewayUsage.js';

const scope = { accountEmail: 'Owner@example.test', product: 'web' };
const user = { email: scope.accountEmail, product: scope.product, installationId: randomUUID(), sessionVersion: 'v2' };
const timestamp = new Date('2026-11-01T12:00:00.000Z');
const window = { from: '2026-11-01T00:00:00Z', to: '2026-11-02T00:00:00Z' };
const lookupScope = { account_email: 'owner@example.test', product: 'web' };

function event(id, usage) {
  return {
    _id: `attempt-final:00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    request_id: randomUUID(),
    ...lookupScope,
    credential_id: 'fixture-private-credential',
    operation: 'chat_text',
    status: 'SUCCEEDED',
    occurred_at: timestamp,
    latency_ms: 5,
    retries: 0,
    usage,
  };
}

describe('gateway usage HTTP reads', () => {
  let app;
  let activeUser;
  let find;
  let aggregate;
  let sort;
  let limit;
  let records;
  let groups;

  beforeEach(async () => {
    getDb.mockReset();
    activeUser = user;
    records = [];
    groups = [];
    limit = vi.fn(() => ({ toArray: async () => records }));
    sort = vi.fn(() => ({ limit }));
    find = vi.fn(() => ({ sort }));
    aggregate = vi.fn(() => ({ toArray: async () => groups }));
    getDb.mockResolvedValue({ collection: () => ({ find, aggregate }) });
    app = Fastify();
    app.addHook('preHandler', async request => { request.user = activeUser; });
    app.register(gatewayUsageRoutes);
    await app.ready();
  });

  afterEach(() => app.close());

  it('blocks legacy sessions and caller-supplied account or product filters', async () => {
    activeUser = { ...user, sessionVersion: 'legacy' };
    expect((await app.inject('/v1/ai/usage/events')).statusCode).toBe(401);
    activeUser = user;
    for (const url of ['/v1/ai/usage/events?accountEmail=other%40example.test', '/v1/ai/usage/events?product=flow']) {
      expect((await app.inject(url)).statusCode).toBe(400);
    }
    expect(getDb).not.toHaveBeenCalled();
  });

  it('scopes the page, limits results, and follows a stable cursor for equal timestamps', async () => {
    const newer = event(2, { source: 'observed', input_tokens: 0, raw: 'internal-provider-metadata' });
    const older = event(1, null);
    records = [newer, older];
    const first = await app.inject('/v1/ai/usage/events?limit=1');
    expect(first.statusCode).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.json().events).toEqual([{
      event_id: newer._id, request_id: newer.request_id, operation: 'chat_text',
      status: 'SUCCEEDED', occurred_at: timestamp.toISOString(), latency_ms: 5,
      retries: 0, usage: { source: 'observed', input_tokens: 0 },
    }]);
    expect(first.body).not.toContain('internal-provider-metadata');
    expect(first.body).not.toContain('fixture-private-credential');
    expect(find).toHaveBeenCalledWith(lookupScope, expect.objectContaining({
      readConcern: { level: 'majority' }, readPreference: 'primary',
      projection: expect.not.objectContaining({ credential_id: 1 }),
    }));
    expect(sort).toHaveBeenCalledWith({ occurred_at: -1, _id: -1 });
    expect(limit).toHaveBeenCalledWith(2);

    records = [older];
    const next = await app.inject(`/v1/ai/usage/events?limit=1&cursor=${first.json().next_cursor}`);
    expect(next.json()).toMatchObject({ events: [{ event_id: older._id, usage: null }], next_cursor: null });
    expect(find).toHaveBeenLastCalledWith({
      ...lookupScope,
      $or: [{ occurred_at: { $lt: timestamp } }, { occurred_at: timestamp, _id: { $lt: newer._id } }],
    }, expect.any(Object));
  });

  it('separates observed, estimated and missing totals within a half-open window', async () => {
    groups = [
      { _id: 'observed', event_count: 2, input_tokens: 0, input_tokens_count: 2 },
      { _id: 'estimated', event_count: 1, output_tokens: 4, output_tokens_count: 1 },
      { _id: 'missing', event_count: 1 },
    ];
    const response = await app.inject(`/v1/ai/usage?${new URLSearchParams(window)}`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      from: '2026-11-01T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z',
      observed: { event_count: 2, counters: { input_tokens: 0 } },
      estimated: { event_count: 1, counters: { output_tokens: 4 } },
      missing: { event_count: 1 },
    });
    expect(aggregate).toHaveBeenCalledWith([
      { $match: { ...lookupScope, occurred_at: { $gte: new Date(window.from), $lt: new Date(window.to) } } },
      { $group: expect.any(Object) },
    ], expect.objectContaining({ readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 3000 }));
  });

  it('rejects malformed page options, invalid dates, and overlong windows before storage', async () => {
    const urls = [
      '/v1/ai/usage/events?limit=101',
      '/v1/ai/usage/events?limit=1.25',
      '/v1/ai/usage/events?limit=1&limit=2',
      '/v1/ai/usage/events?cursor=bogus',
      '/v1/ai/usage',
      '/v1/ai/usage?from=2026-02-30T00:00:00Z&to=2026-04-01T00:00:00Z',
      '/v1/ai/usage?from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z',
    ];
    for (const url of urls) expect((await app.inject(url)).statusCode).toBe(400);
    expect(getDb).not.toHaveBeenCalled();
  });

  it('sanitizes storage errors', async () => {
    getDb.mockRejectedValueOnce(new Error('fixture internal Mongo error'));
    const response = await app.inject('/v1/ai/usage/events');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ code: 'GATEWAY_UNAVAILABLE', error: 'Usage temporarily unavailable' });
    expect(response.body).not.toContain('fixture internal Mongo error');
  });
});

const mongoUrl = process.env.GATEWAY_TEST_MONGO_URL;
describe.skipIf(!mongoUrl)('gateway usage with disposable MongoDB', () => {
  let client;
  beforeAll(async () => {
    const url = new URL(mongoUrl);
    if (url.protocol !== 'mongodb:' || url.hostname !== '127.0.0.1' || !url.port ||
        url.username || url.password || url.search || url.hash) {
      throw new Error('Use a disposable loopback MongoDB fixture with an explicit port');
    }
    client = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 3000 });
    await client.connect();
    getDb.mockResolvedValue(client.db(`gateway_usage_test_${randomUUID().replaceAll('-', '')}`));
  });
  afterAll(async () => { await client?.close(); });

  it('filters account and product, pages through tied timestamps, and keeps counters separate', async () => {
    const collection = (await getDb()).collection('gateway_usage_events');
    await collection.createIndex({ account_email: 1, product: 1, occurred_at: -1, _id: -1 });
    await collection.insertMany([
      event(1, undefined),
      event(2, { source: 'estimated', input_tokens: 5 }),
      event(3, { source: 'observed', input_tokens: 2 }),
      { ...event(4, { source: 'observed', input_tokens: 10 }), account_email: 'different@example.test' },
      { ...event(5, { source: 'observed', input_tokens: 10 }), product: 'flow' },
      { ...event(6, { source: 'observed', input_tokens: 10 }), occurred_at: new Date(window.to) },
    ], { writeConcern: { w: 'majority' }, ignoreUndefined: true });
    const first = await listGatewayUsageEvents(scope, { limit: '2' });
    const second = await listGatewayUsageEvents(scope, { limit: '2', cursor: first.next_cursor });
    expect([...first.events, ...second.events].map(entry => entry.event_id)).toEqual([6, 3, 2, 1].map(id => event(id)._id));
    expect(second.next_cursor).toBeNull();
    expect(await summarizeGatewayUsage(scope, window)).toMatchObject({
      observed: { event_count: 1, counters: { input_tokens: 2 } },
      estimated: { event_count: 1, counters: { input_tokens: 5 } },
      missing: { event_count: 1 },
    });
  });
});
