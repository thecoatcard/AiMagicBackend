import { randomUUID } from 'node:crypto';
import { aggregate as aggregateRows } from '../helpers/gatewayUsageFixture.js';
import Fastify from 'fastify';
import { MongoClient } from 'mongodb';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { getDb } = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({ getDb }));

import { listGatewayUsageEvents, summarizeGatewayUsage } from '../../src/db/gatewayUsageReads.js';
import { gatewayUsageRoutes } from '../../src/routes/gatewayUsage.js';

const scope = { accountId:'a'.repeat(24),accountEmail: 'Owner@example.test', product: 'web' };
const user = { accountId:scope.accountId,email: scope.accountEmail, product: scope.product, installationId: randomUUID(), sessionVersion: 'v2' };
const timestamp = new Date('2026-11-01T12:00:00.000Z');
const window = { from: '2026-11-01T00:00:00Z', to: '2026-11-02T00:00:00Z' };
const lookupScope = { account_id:scope.accountId,usage_scope_version:1,product: 'web' };

function event(id, usage) {
  return {
    _id: `attempt-final:00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    request_id: randomUUID(),
    ...lookupScope,account_email:'owner@example.test',installation_id:user.installationId,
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
    app.addHook('preHandler', async request => { request.user = activeUser; request.headers.authorization='Bearer synthetic-fixture'; });
    app.register(gatewayUsageRoutes,{validateIdentity:async()=>({valid:true,...activeUser,verifiedAccountId:activeUser.accountId})});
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
    groups = [{ logical: [{ requests: 3, attempts: 4, succeeded: 2, failed: 1, cancelled: 0, unresolved: 0 }], usage: [
      { _id: 'observed', event_count: 2, input_tokens: 0, input_tokens_count: 2 },
      { _id: 'estimated', event_count: 1, output_tokens: 4, output_tokens_count: 1 },
      { _id: 'missing', event_count: 1 },
    ] }];
    const response = await app.inject(`/v1/ai/usage?${new URLSearchParams(window)}`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      from: '2026-11-01T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z',coverage:'bound-receipts-only',
      observed: { event_count: 2, counters: { input_tokens: 0 } },
      estimated: { event_count: 1, counters: { output_tokens: 4 } },
      missing: { event_count: 1 },
      request_count: 3, attempt_count: 4, request_outcomes: { succeeded: 2, failed: 1, cancelled: 0, unresolved: 0 },
    });
    expect(aggregate).toHaveBeenCalledWith([
      { $match: { ...lookupScope, occurred_at: { $gte: new Date(window.from), $lt: new Date(window.to) } } },
      { $facet: { logical: expect.any(Array), usage: expect.any(Array) } },
    ], expect.objectContaining({ readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 3000 }));
  });

  it('keeps observed tokens and attempt counts while aggregating all relay audio as estimated', async () => {
    records = [
      event(1, { source: 'observed', input_tokens: 0, total_tokens: 7, audio_input_bytes: 640, audio_output_bytes: 0 }),
      event(2, { source: 'estimated', audio_input_bytes: 320, audio_input_duration_ms: 10 }),
      event(3, { source: 'observed', input_tokens: 4 }),
      event(4, null),
      { ...event(5, { source: 'observed', input_tokens: 3 }), account_email: 'other@example.test',account_id:'b'.repeat(24) },
    ];
    aggregate.mockImplementationOnce(pipeline => ({ toArray: async () => aggregateRows(records, pipeline) }));
    const response = await app.inject('/v1/ai/usage?' + new URLSearchParams(window));
    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result.observed).toEqual({ event_count: 2, counters: { input_tokens: 4, total_tokens: 7 } });
    expect(result.estimated).toEqual({ event_count: 1, audio_event_count: 2,
      counters: { audio_input_bytes: 960, audio_output_bytes: 0, audio_input_duration_ms: 10 } });
    expect(result.missing).toEqual({ event_count: 1 });
    expect(result).toMatchObject({ request_count: 4, attempt_count: 4 });
  });

  it('marks relay audio, including zero-only measurements, separately on installed usage events', async () => {
    records = [
      event(1, { source: 'observed', total_tokens: 7, audio_input_bytes: 640 }),
      event(2, { source: 'estimated', audio_output_bytes: 0 }),
      event(3, { source: 'observed', input_tokens: 0 }),
      event(4, null),
    ];
    const response = await app.inject('/v1/ai/usage/events');
    expect(response.statusCode).toBe(200);
    expect(response.json().events.map(item => item.usage)).toEqual([
      { source: 'observed', total_tokens: 7, audio_input_bytes: 640, audio_source: 'estimated' },
      { source: 'estimated', audio_output_bytes: 0, audio_source: 'estimated' },
      { source: 'observed', input_tokens: 0 }, null,
    ]);
    expect(records[0].usage).not.toHaveProperty('audio_source');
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


  it('accepts a fall-DST Dictation calendar month without broadening account, product, or half-open scope', async () => {
    // Europe/Berlin, October 2026: midnight-to-midnight crosses the one-hour fall-back.
    const start = '2026-09-30T22:00:00.000Z';
    const end = '2026-10-31T23:00:00.000Z';
    const url = '/v1/ai/usage?' + new URLSearchParams({ from: start, to: end });
    activeUser = { ...user, product: 'dictation' };
    const dictation = { product: 'dictation', operation: 'dictation_live' };
    records = [
      { ...event(1, null), ...dictation, occurred_at: new Date(start) },
      { ...event(2, null), ...dictation, occurred_at: new Date(new Date(end).getTime() - 1) },
      { ...event(3, null), ...dictation, occurred_at: new Date(end) },
      { ...event(4, null), ...dictation, account_email: 'other@example.test',account_id:'b'.repeat(24), occurred_at: new Date(start) },
      { ...event(5, null), occurred_at: new Date(start) },
    ];
    aggregate.mockImplementationOnce(pipeline => ({ toArray: async () => aggregateRows(records, pipeline) }));

    const response = await app.inject(url);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ from: start, to: end, request_count: 2, attempt_count: 2 });
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(aggregate.mock.calls[0][0][0]).toEqual({
      $match: { account_id:scope.accountId,usage_scope_version:1, product: 'dictation', occurred_at: { $gte: new Date(start), $lt: new Date(end) } },
    });

    getDb.mockClear();
    for (const product of ['web', 'flow', 'interview', 'coatcard', 'api']) {
      activeUser = { ...user, product, role: 'owner' };
      const rejected = await app.inject(url);
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().error).toContain('31 days');
      expect((await app.inject(url + '&product=dictation')).statusCode).toBe(400);
    }
    activeUser = { ...user, product: 'dictation', sessionVersion: 'legacy' };
    expect((await app.inject(url)).statusCode).toBe(401);
    expect(getDb).not.toHaveBeenCalled();
  });

  it('caps authenticated Dictation at exactly 32 elapsed days and still rejects reversed/empty windows', async () => {
    activeUser = { ...user, product: 'dictation' };
    const summary = (from, to) => app.inject('/v1/ai/usage?' + new URLSearchParams({ from, to }));
    const start = '2026-10-01T00:00:00.000Z';
    const atLimit = '2026-11-02T00:00:00.000Z';
    expect((await summary(start, atLimit)).statusCode).toBe(200);
    getDb.mockClear();
    for (const [from, to] of [[start, '2026-11-02T00:00:00.001Z'], [atLimit, start], [start, start]]) {
      const result = await summary(from, to);
      expect(result.statusCode).toBe(400);
      expect(result.json().error).toContain('32 days');
    }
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
      { ...event(4, { source: 'observed', input_tokens: 10 }), account_email: 'owner@example.test',account_id:'b'.repeat(24) },
      { ...event(5, { source: 'observed', input_tokens: 10 }), product: 'flow' },
      { ...event(6, { source: 'observed', input_tokens: 10 }), occurred_at: new Date(window.to) },
      { ...event(7,{source:'observed',input_tokens:999}),account_id:undefined,usage_scope_version:undefined },
    ], { writeConcern: { w: 'majority' }, ignoreUndefined: true });
    const actual=Fastify();let live={valid:true,...user,verifiedAccountId:user.accountId};
    actual.addHook('preHandler',async req=>{req.user=user;req.headers.authorization='Bearer fixture';});
    await actual.register(gatewayUsageRoutes,{validateIdentity:async()=>live});
    try {
      const scoped=await actual.inject('/v1/ai/usage?'+new URLSearchParams(window));
      expect(scoped.statusCode).toBe(200);expect(scoped.json().observed.counters.input_tokens).toBe(2);
      live={...live,verifiedAccountId:'b'.repeat(24),accountId:'b'.repeat(24)};
      expect((await actual.inject('/v1/ai/usage/events')).statusCode).toBe(401);
    }finally{await actual.close();}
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
