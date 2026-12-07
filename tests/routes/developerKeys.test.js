import { Writable } from 'node:stream';
import jwt from 'jsonwebtoken';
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
    validateSession.mockResolvedValue({ valid: true, email, role: 'user', sessionId: 'console-session', client: 'web' });
    getUser.mockResolvedValue({ email, role: 'user', status: 'active', plan: 'premium', developer_api_access: true });
    stored = [{ ...original }];
    createDeveloperKey.mockImplementation(async () => ({ key: initialSecret, record: stored[0] }));
    listDeveloperKeys.mockImplementation(async () => stored);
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

  it('shows no keys and an upgrade hint to free users', async () => {
    getUser.mockResolvedValue({ email, status: 'active', plan: 'free', developer_api_access: true });
    const response = await send('GET');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ keys: [], access: { allowed: false, code: 'premium_required' } });
    expect(listDeveloperKeys).not.toHaveBeenCalled();
    for (const [url, payload] of [[keysUrl, { name: 'CI' }], [keysUrl + '/original-id/rotate']]) {
      const denied = await send('POST', url, payload);
      expect(denied.statusCode).toBe(403);
      expect(denied.json().code).toBe('premium_required');
    }
    expect(createDeveloperKey).not.toHaveBeenCalled();
    expect(rotateDeveloperKey).not.toHaveBeenCalled();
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

  it('requires session authentication when enabled and registers the usage placeholder', async () => {
    expect((await app.inject({ method: 'GET', url: keysUrl })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: usageUrl })).statusCode).toBe(401);
    expect((await send('GET', usageUrl)).statusCode).toBe(501);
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
    const response = await send('GET', usageUrl + '?key_id=first&key_id=second');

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
