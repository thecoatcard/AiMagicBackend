import { aggregate as aggregateUsageFixture } from '../helpers/gatewayUsageFixture.js';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import jwt from 'jsonwebtoken';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { buildServer } from '../../src/server.js';
import { validateSession } from '../../src/auth/session.js';
import { writeAuditLog } from '../../src/db/auditLog.js';
import {
  createDeveloperKey, listDeveloperKeys, revokeDeveloperKey, rotateDeveloperKey,
} from '../../src/db/developerApiKeys.js';
import { getUser } from '../../src/db/users.js';
import { invalidateKey } from '../../src/developer/keyCache.js';

const { usageAggregate, usageCollection } = vi.hoisted(() => ({
  usageAggregate: vi.fn(), usageCollection: vi.fn(),
}));
vi.mock('../../src/db/client.js', async importOriginal => ({
  ...await importOriginal(),
  getDb: async () => ({ collection: usageCollection }),
}));

vi.mock('../../src/auth/session.js', async importOriginal => ({
  ...await importOriginal(),
  validateSession: vi.fn(),
}));
vi.mock('../../src/db/auditLog.js', async importOriginal => ({
  ...await importOriginal(),
  writeAuditLog: vi.fn(),
}));
vi.mock('../../src/db/users.js', async importOriginal => ({
  ...await importOriginal(),
  getUser: vi.fn(),
}));
vi.mock('../../src/db/developerApiKeys.js', async importOriginal => ({
  ...await importOriginal(),
  createDeveloperKey: vi.fn(),
  listDeveloperKeys: vi.fn(),
  revokeDeveloperKey: vi.fn(),
  rotateDeveloperKey: vi.fn(),
}));
vi.mock('../../src/developer/keyCache.js', () => ({
  invalidateKey: vi.fn(),
}));
vi.mock('../../src/redis/systemConfig.js', async importOriginal => ({
  ...await importOriginal(),
  isMaintenanceMode: vi.fn().mockResolvedValue(false),
  getSystemConfigCached: vi.fn().mockResolvedValue('1'),
}));
const logRows = vi.hoisted(() => []);
vi.mock('../../src/logging/loggerOptions.js', () => ({
  buildLoggerOptions: () => ({
    stream: new Writable({
      write(chunk, _encoding, done) {
        logRows.push(JSON.parse(chunk.toString()));
        done();
      },
    }),
  }),
}));

const keysUrl = '/v1/developer/keys';
const usageUrl = '/v1/developer/usage';
const usageWindow = usageUrl + '?from=2026-12-01&to=2026-12-31';
const mongoUrl = process.env.GATEWAY_TEST_MONGO_URL;
const email = 'developer@example.test';
const original = {
  key_id: 'original-id',
  account_email: email,
  name: 'CI',
  prefix: 'aimk_test000',
  scopes: ['chat', 'embeddings'],
  created_at: new Date('2026-12-01T00:00:00Z'),
  last_used_at: null,
  revoked_at: null,
  hash: 'original-test-hash',
  active_slot: 0,
  _id: 'mongo-id',
};
const replacement = {
  ...original, key_id: 'replacement-id', prefix: 'aimk_test111', hash: 'replacement-test-hash',
};
const initialSecret = 'test-only-initial-secret';
const replacementSecret = 'test-only-replacement-secret';

describe('Developer API console routes', () => {
  let app;
  let headers;
  let stored;
  let serviceReady;

  function send(method, url = keysUrl, payload) {
    return app.inject({ method, url, headers, payload });
  }

  beforeAll(async () => {
    app = buildServer({ isReady: () => serviceReady });
    await app.ready();
    headers = { authorization: 'Bearer ' + jwt.sign({ email }, config.jwtSecret) };
  });
  afterAll(async () => { await app.close(); });

  beforeEach(() => {
    vi.clearAllMocks();
    logRows.length = 0;
    serviceReady = true;
    config.developerApiEnabled = true;
    config.developerApiPublic = false;
    usageCollection.mockReturnValue({ aggregate: usageAggregate });
    usageAggregate.mockReturnValue({ toArray: async () => [] });
    validateSession.mockResolvedValue({ valid: true, email, role: 'user', sessionId: 'console-session', client: 'web' });
    getUser.mockResolvedValue({ email, role: 'user', status: 'active', plan: 'premium', developer_api_access: true });
    stored = [{ ...original }];
    createDeveloperKey.mockImplementation(async () => ({ key: initialSecret, record: stored[0] }));
    listDeveloperKeys.mockImplementation(async (accountEmail, { activeOnly, historyOnly, limit } = {}) => stored.filter(row =>
      row.account_email === accountEmail && (!activeOnly || row.revoked_at === null) &&
      (!historyOnly || row.revoked_at != null)).slice(0, limit ?? stored.length));
    revokeDeveloperKey.mockImplementation(async ({ accountEmail, keyId }) => {
      const record = stored.find(row => row.account_email === accountEmail && row.key_id === keyId && row.revoked_at === null);
      if (!record) return null;
      record.revoked_at = new Date();
      return record;
    });
    rotateDeveloperKey.mockImplementation(async ({ accountEmail, keyId }) => {
      const record = await revokeDeveloperKey({ accountEmail, keyId });
      if (!record) return null;
      stored.unshift({ ...replacement });
      return { key: replacementSecret, record: replacement, previousHash: record.hash };
    });
  });

  it('allows an expired Premium user to list and revoke only their own active keys', async () => {
    getUser.mockResolvedValue({
      email, status: 'active', plan: 'premium', premium_expires_at: new Date(0), developer_api_access: true,
    });
    stored.push(
      { ...original, key_id: 'revoked-id', revoked_at: new Date() },
      { ...original, key_id: 'other-id', account_email: 'other@example.test' },
    );
    const response = await send('GET');

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json().access).toEqual({ allowed: false, code: 'premium_required' });
    expect(response.json().keys).toEqual([{
      key_id: original.key_id, name: original.name, prefix: original.prefix, scopes: original.scopes,
      created_at: original.created_at.toISOString(), last_used_at: null, revoked_at: null,
    }]);
    expect(listDeveloperKeys).toHaveBeenCalledExactlyOnceWith(email, { activeOnly: true });
    for (const [url, payload] of [[keysUrl, { name: 'CI' }], [keysUrl + '/original-id/rotate']]) {
      const denied = await send('POST', url, payload);
      expect(denied.statusCode).toBe(403);
      expect(denied.json().code).toBe('premium_required');
    }
    expect(createDeveloperKey).not.toHaveBeenCalled();
    expect(rotateDeveloperKey).not.toHaveBeenCalled();
    expect((await send('DELETE', keysUrl + '/other-id')).statusCode).toBe(404);
    expect((await send('DELETE', keysUrl + '/original-id')).statusCode).toBe(204);
    expect((await send('GET')).json().keys).toEqual([]);
  });

  it('creates a key for an eligible premium beta user and reveals the secret once', async () => {
    const response = await send('POST', keysUrl, { name: ' CI ' });
    const metadata = {
      key_id: original.key_id,
      name: original.name,
      prefix: original.prefix,
      scopes: original.scopes,
      created_at: original.created_at.toISOString(),
    };

    expect(response.statusCode).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ ...metadata, key: initialSecret });
    expect(createDeveloperKey).toHaveBeenCalledExactlyOnceWith({ accountEmail: email, name: 'CI' });

    const listed = await send('GET');
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({
      keys: [{ ...metadata, last_used_at: null, revoked_at: null }],
      next_cursor: null,
      access: { allowed: true },
    });
  });

  it('rejects blank or oversize names and reports a full active slot limit', async () => {
    for (const name of ['   ', 'x'.repeat(65), 123]) {
      expect((await send('POST', keysUrl, { name })).statusCode).toBe(400);
    }
    expect(createDeveloperKey).not.toHaveBeenCalled();

    createDeveloperKey.mockRejectedValueOnce(Object.assign(new Error('limit'), { code: 'KEY_LIMIT' }));
    const response = await send('POST', keysUrl, { name: 'CI' });
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('KEY_LIMIT');
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it('invalidates a revoked key even when the caller no longer qualifies', async () => {
    getUser.mockResolvedValue({ email, status: 'active', plan: 'free' });
    const response = await send('DELETE', keysUrl + '/original-id');

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect(revokeDeveloperKey).toHaveBeenCalledExactlyOnceWith({ accountEmail: email, keyId: original.key_id });
    expect(invalidateKey).toHaveBeenCalledExactlyOnceWith(original.hash);
    expect(invalidateKey.mock.invocationCallOrder[0]).toBeGreaterThan(revokeDeveloperKey.mock.invocationCallOrder[0]);
    expect(stored[0].revoked_at).toBeInstanceOf(Date);
  });

  it('returns durable revocation but does not say cache propagation was confirmed', async () => {
    invalidateKey.mockRejectedValueOnce(new Error('fixture invalidation failed'));
    const response = await send('DELETE', keysUrl + '/original-id');
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ revoked: true, cache_invalidation: 'unconfirmed' });
    expect(stored[0].revoked_at).toBeInstanceOf(Date);
  });

  it('still reveals the replacement key once when rotation committed but invalidation is unconfirmed', async () => {
    invalidateKey.mockRejectedValueOnce(new Error('fixture invalidation failed'));
    const response = await send('POST', keysUrl + '/original-id/rotate');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({ key: replacementSecret, cache_invalidation: 'unconfirmed' });
    expect(stored[1].revoked_at).toBeInstanceOf(Date);
  });

  it('rotates to a new key, revokes the old one and invalidates its hash', async () => {
    const response = await send('POST', keysUrl + '/original-id/rotate');

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      key: replacementSecret,
      key_id: replacement.key_id,
      name: replacement.name,
      prefix: replacement.prefix,
      scopes: replacement.scopes,
      created_at: replacement.created_at.toISOString(),
    });
    expect(rotateDeveloperKey).toHaveBeenCalledExactlyOnceWith({ accountEmail: email, keyId: original.key_id });
    expect(invalidateKey).toHaveBeenCalledExactlyOnceWith(original.hash);
    expect(stored[1].revoked_at).toBeInstanceOf(Date);
  });

  it('still delivers the replacement secret when cache invalidation fails after commit', async () => {
    invalidateKey.mockRejectedValueOnce(new Error('Cache service unavailable'));
    const response = await send('POST', keysUrl + '/original-id/rotate');

    expect(response.statusCode).toBe(200);
    expect(response.json().key).toBe(replacementSecret);
    expect(stored[1].revoked_at).toBeInstanceOf(Date);
    expect(writeAuditLog).toHaveBeenCalledOnce();
  });

  it('returns 404 for another account\'s key', async () => {
    stored[0].account_email = 'other@example.test';
    expect((await send('DELETE', keysUrl + '/original-id')).statusCode).toBe(404);
    expect((await send('POST', keysUrl + '/original-id/rotate')).statusCode).toBe(404);
    expect(stored[0].revoked_at).toBeNull();
    expect(invalidateKey).not.toHaveBeenCalled();
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it.each([true, false])('returns 404 on disabled console routes before auth or validation (ready=%s)', async ready => {
    serviceReady = ready;
    config.developerApiEnabled = false;
    for (const [method, url] of [
      ['GET', keysUrl], ['POST', keysUrl], ['POST', keysUrl + '/original-id/rotate'],
      ['DELETE', keysUrl + '/original-id'], ['GET', usageUrl],
    ]) {
      expect((await app.inject({ method, url })).statusCode).toBe(404);
    }
    expect(validateSession).not.toHaveBeenCalled();
    expect(getUser).not.toHaveBeenCalled();
  });

  it('requires an eligible session for usage when enabled', async () => {
    expect((await app.inject({ method: 'GET', url: keysUrl })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: usageWindow })).statusCode).toBe(401);
    getUser.mockResolvedValue({ email, status: 'active', plan: 'free' });
    const response = await send('GET', usageWindow);
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('premium_required');
    expect(usageAggregate).not.toHaveBeenCalled();
  });

  it('returns UTC usage grouped by date and API key for a 31-day inclusive window', async () => {
    const days = [
      { date: '2026-12-01', key_id: original.key_id, requests: 2, prompt_tokens: 13, completion_tokens: 5, errors: 1 },
      { date: '2026-12-01', key_id: replacement.key_id, requests: 1, prompt_tokens: 7, completion_tokens: 4, errors: 0 },
      { date: '2026-12-31', key_id: original.key_id, requests: 1, prompt_tokens: 0, completion_tokens: 0, errors: 0 },
    ];
    usageAggregate.mockReturnValueOnce({ toArray: async () => [{
      tokens: days.map(({ date, key_id, prompt_tokens, completion_tokens }) => ({ _id: { date, key_id }, prompt_tokens, completion_tokens })),
      completed: days.map(({ date, key_id, requests, errors }) => ({ _id: { date, key_id }, requests, errors })),
    }] });
    const response = await send('GET', usageWindow);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ timezone: 'UTC', days });
    expect(usageCollection).toHaveBeenCalledWith('gateway_usage_events');
    const [pipeline] = usageAggregate.mock.calls[0];
    const groups = pipeline[1].$facet.completed.filter(stage => stage.$group).map(stage => stage.$group._id);
    expect(groups[0]).toMatchObject({ key_id: '$api_key_id', request_id: '$request_id' });
    expect(groups[1]).toEqual({
      date: { $dateToString: { date: '$completed_at', format: '%Y-%m-%d', timezone: 'UTC' } }, key_id: '$_id.key_id',
    });
    expect(pipeline[0].$match).toMatchObject({
      account_email: email,
      product: 'api',
      api_key_id: { $exists: true },
      occurred_at: { $gte: new Date('2026-12-01T00:00:00Z'), $lt: new Date('2027-01-01T00:00:00Z') },
    });
  });

  it('scopes the key filter to the authenticated account and API product', async () => {
    const response = await send('GET', usageWindow
      + '&key_id=foreign-id&account_email=other%40example.test&product=web');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ timezone: 'UTC', days: [] });
    expect(usageAggregate.mock.calls[0][0][0].$match).toMatchObject({
      account_email: email, product: 'api', api_key_id: 'foreign-id',
    });
  });

  it('attributes a cross-midnight retry to the final UTC day without moving observed tokens', async () => {
    const rows = [];
    const event = (time, id, status, usage, fields = {}) => ({
      account_email: email, product: 'api', api_key_id: original.key_id, request_id: id,
      occurred_at: new Date(time), status, usage, ...fields,
    });
    const observed = (input_tokens, output_tokens) => ({ source: 'observed', input_tokens, output_tokens });
    rows.push(
      event('2026-11-30T23:59:59.999Z', 'before', 'SUCCEEDED', observed(99, 99)),
      event('2026-12-01T23:59:59.999Z', 'retry', 'FAILED', observed(3, 1), { retry_planned: true }),
      event('2026-12-02T00:00:00.000Z', 'retry', 'SUCCEEDED', observed(7, 2)),
      event('2026-12-01T08:00:00.000Z', 'old-shape', 'FAILED', observed(1, 0)),
      event('2026-12-02T08:00:00.000Z', 'old-shape', 'SUCCEEDED', observed(2, 0)),
      event('2026-12-02T10:00:00.000Z', 'other-key', 'SUCCEEDED', observed(87, 87), { api_key_id: replacement.key_id }),
      event('2026-12-02T10:00:00.000Z', 'other-account', 'SUCCEEDED', observed(86, 86), { account_email: 'foreign@example.test' }),
      event('2026-12-02T10:00:00.000Z', 'other-product', 'SUCCEEDED', observed(85, 85), { product: 'flow' }),
      event('2026-12-02T13:00:00.000Z', 'pending', 'FAILED', null, { retry_planned: true }),
      event('2026-12-03T00:00:00.000Z', 'after', 'SUCCEEDED', observed(98, 98)),
    );
    usageAggregate.mockImplementation(pipeline => ({ toArray: async () => aggregateUsageFixture(rows, pipeline) }));
    const range = '&key_id=' + original.key_id;
    const response = await send('GET', usageUrl + '?from=2026-12-01&to=2026-12-02' + range);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ timezone: 'UTC', days: [
      { date: '2026-12-01', key_id: original.key_id, requests: 0, prompt_tokens: 4, completion_tokens: 1, errors: 0 },
      { date: '2026-12-02', key_id: original.key_id, requests: 2, prompt_tokens: 9, completion_tokens: 2, errors: 0 },
    ] });
    const yesterday = await send('GET', usageUrl + '?from=2026-12-01&to=2026-12-01' + range);
    // In a historical slice absent legacy markers cannot reveal future retries; the flagged retry is not counted.
    expect(yesterday.json().days[0]).toMatchObject({ requests: 1, errors: 1, prompt_tokens: 4 });
  });

  it.skipIf(!mongoUrl)('aggregates actual attempt events without leaking or double-counting requests', async () => {
    const url = new URL(mongoUrl);
    if (url.protocol !== 'mongodb:' || url.hostname !== '127.0.0.1' || !url.port ||
        url.username || url.password || url.search || url.hash) {
      throw new Error('Use a disposable loopback MongoDB fixture with an explicit port');
    }
    const client = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 3000 });
    const db = client.db('developer_usage_test_' + randomUUID());
    const collection = db.collection('gateway_usage_events');
    const firstDay = {
      account_email: email, product: 'api', api_key_id: original.key_id, request_id: 'retried',
      occurred_at: new Date('2026-12-01T00:00:00Z'),
    };
    const observed = { source: 'observed', input_tokens: 3, output_tokens: 2 };
    try {
      await client.connect();
      await collection.insertMany([
        { ...firstDay, status: 'FAILED', retry_planned: true, usage: observed },
        { ...firstDay, status: 'SUCCEEDED', usage: { ...observed, input_tokens: 10, output_tokens: 5 } },
        { ...firstDay, request_id: 'failed', status: 'FAILED', usage: { source: 'estimated', input_tokens: 999 } },
        { ...firstDay, request_id: 'uncertain', status: 'UNRESOLVED', usage: null },
        { ...firstDay, request_id: 'cancelled', status: 'CANCELLED', usage: null },
        { ...firstDay, request_id: 'other-key', api_key_id: replacement.key_id, status: 'SUCCEEDED', usage: observed },
        { ...firstDay, request_id: 'foreign', account_email: 'other@example.test', status: 'SUCCEEDED', usage: observed },
        { ...firstDay, request_id: 'other-product', product: 'web', status: 'SUCCEEDED', usage: observed },
        { account_email: email, product: 'api', request_id: 'legacy', occurred_at: firstDay.occurred_at, status: 'SUCCEEDED' },
        { ...firstDay, request_id: 'last-moment', occurred_at: new Date('2026-12-31T23:59:59.999Z'), status: 'SUCCEEDED' },
        { ...firstDay, request_id: 'outside', occurred_at: new Date('2027-01-01T00:00:00Z'), status: 'SUCCEEDED' },
      ], { writeConcern: { w: 'majority' } });
      usageCollection.mockReturnValue(collection);

      const days = [
        { date: '2026-12-01', key_id: original.key_id, requests: 4, prompt_tokens: 13, completion_tokens: 7, errors: 3 },
        { date: '2026-12-01', key_id: replacement.key_id, requests: 1, prompt_tokens: 3, completion_tokens: 2, errors: 0 },
        { date: '2026-12-31', key_id: original.key_id, requests: 1, prompt_tokens: 0, completion_tokens: 0, errors: 0 },
      ];
      const all = await send('GET', usageWindow);
      expect(all.statusCode).toBe(200);
      expect(all.json()).toEqual({ timezone: 'UTC', days });

      const filtered = await send('GET', usageUrl + '?from=2026-12-01&to=2026-12-01&key_id=' + replacement.key_id);
      expect(filtered.statusCode).toBe(200);
      expect(filtered.json()).toEqual({ timezone: 'UTC', days: [days[1]] });
    } finally {
      try { await db.dropDatabase(); } finally { await client.close(); }
    }
  });

  it.each([
    '',
    '?from=2026-12-01',
    '?from=2026-12-01&to=2027-01-01',
    '?from=2026-12-02&to=2026-12-01',
    '?from=2026-02-29&to=2026-03-01',
    '?from=2026-12-1&to=2026-12-02',
    '?from=2026-12-01T00%3A00%3A00Z&to=2026-12-02',
  ])('rejects an invalid calendar window %s before querying usage', async query => {
    expect((await send('GET', usageUrl + query)).statusCode).toBe(400);
    expect(usageAggregate).not.toHaveBeenCalled();
  });

  it.each([
    ['create', createDeveloperKey, 'POST', keysUrl, { name: 'CI' }],
    ['list', listDeveloperKeys, 'GET', keysUrl],
    ['rotate', rotateDeveloperKey, 'POST', keysUrl + '/original-id/rotate'],
    ['revoke', revokeDeveloperKey, 'DELETE', keysUrl + '/original-id'],
    ['console account lookup', getUser, 'GET', keysUrl],
  ])('does not expose database errors from %s in responses or logs', async (operation, storage, method, url, payload) => {
    const privateDetails = 'test-only-db.index hash=synthetic-internal-hash';
    const databaseError = Object.assign(new Error('E11000 duplicate key: ' + privateDetails), {
      code: 11000,
      keyValue: { hash: 'synthetic-internal-hash' },
    });
    if (operation === 'console account lookup') {
      getUser.mockResolvedValueOnce({ email, status: 'active' });
    }
    storage.mockRejectedValueOnce(databaseError);

    const response = await send(method, url, payload);

    expect(response.statusCode).toBe(500);
    expect(response.body.includes(privateDetails)).toBe(false);
    expect(JSON.stringify(logRows).includes('synthetic-internal-hash')).toBe(false);
    expect(response.json()).toEqual({ error: 'Developer API console request failed', code: 'INTERNAL_ERROR' });
  });

  it('keeps auth storage failures generic in the response and request log', async () => {
    const privateDetails = 'test-only-auth-db.storage-details';
    getUser.mockRejectedValueOnce(new Error(privateDetails));

    const response = await send('GET');

    expect(response.statusCode).toBe(503);
    expect(response.body.includes(privateDetails)).toBe(false);
    expect(JSON.stringify(logRows).includes(privateDetails)).toBe(false);
  });

  it('preserves a safe 400 response for malformed JSON', async () => {
    const response = await app.inject({
      method: 'POST',
      url: keysUrl,
      headers: { ...headers, 'content-type': 'application/json' },
      payload: '{"name":',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: 'Bad Request',
      code: 'FST_ERR_CTP_INVALID_JSON_BODY',
      message: 'Invalid console request',
      statusCode: 400,
    });
    expect(createDeveloperKey).not.toHaveBeenCalled();
  });

  it('preserves a safe 400 response for a schema validation error', async () => {
    const response = await send('GET', usageWindow + '&key_id=first&key_id=second');

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: 'Bad Request',
      code: 'FST_ERR_VALIDATION',
      message: 'Invalid console request',
      statusCode: 400,
    });
  });

  it('returns startup readiness for enabled console routes and other /v1 routes', async () => {
    serviceReady = false;
    const enabled = await send('GET');
    expect(enabled.statusCode).toBe(503);
    expect(enabled.headers['retry-after']).toBe('5');
    expect(enabled.json().code).toBe('SERVICE_STARTING');

    config.developerApiEnabled = false;
    const unrelated = await send('GET', '/v1/users/me');
    expect(unrelated.statusCode).toBe(503);
    expect(unrelated.json().code).toBe('SERVICE_STARTING');
    expect(validateSession).not.toHaveBeenCalled();
  });

  it('audits each successful change with only the key ID and prefix', async () => {
    expect((await send('POST', keysUrl, { name: 'CI' })).statusCode).toBe(201);
    expect((await send('POST', keysUrl + '/original-id/rotate')).statusCode).toBe(200);
    expect((await send('DELETE', keysUrl + '/replacement-id')).statusCode).toBe(204);

    expect(writeAuditLog.mock.calls).toEqual([
      ['create', original], ['rotate', replacement], ['revoke', replacement],
    ].map(([action, record]) => [{
      actorEmail: email,
      action: 'developer_key.' + action,
      targetEmail: email,
      meta: { key_id: record.key_id, prefix: record.prefix },
    }]));
  });
});
