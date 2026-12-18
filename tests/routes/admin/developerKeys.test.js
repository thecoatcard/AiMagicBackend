import { Writable } from 'node:stream';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateSession } from '../../../src/auth/session.js';
import { config } from '../../../src/config.js';
import { getDb } from '../../../src/db/client.js';
import {
  createDeveloperKey, listAdminDeveloperKeys, revokeDeveloperKey,
} from '../../../src/db/developerApiKeys.js';
import { getUser, setDeveloperApiAccess } from '../../../src/db/users.js';
import { invalidateAccount, invalidateKey } from '../../../src/developer/keyCache.js';
import { buildServer } from '../../../src/server.js';

vi.mock('../../../src/auth/session.js', async importOriginal => ({
  ...await importOriginal(),
  validateSession: vi.fn(),
}));
vi.mock('../../../src/db/auditLog.js', async importOriginal => ({
  ...await importOriginal(),
  writeAuditLog: vi.fn(),
}));
vi.mock('../../../src/db/developerApiKeys.js', async importOriginal => ({
  ...await importOriginal(),
  createDeveloperKey: vi.fn(),
  listAdminDeveloperKeys: vi.fn(),
  revokeDeveloperKey: vi.fn(),
}));
vi.mock('../../../src/db/users.js', async importOriginal => ({
  ...await importOriginal(),
  getUser: vi.fn(),
  setDeveloperApiAccess: vi.fn(),
}));
vi.mock('../../../src/developer/keyCache.js', () => ({
  invalidateAccount: vi.fn(),
  invalidateKey: vi.fn(),
}));
vi.mock('../../../src/redis/systemConfig.js', async importOriginal => ({
  ...await importOriginal(),
  isMaintenanceMode: vi.fn().mockResolvedValue(false),
  getSystemConfigCached: vi.fn().mockResolvedValue('1'),
}));
const auditInsert = vi.hoisted(() => vi.fn());
vi.mock('../../../src/db/client.js', async importOriginal => ({
  ...await importOriginal(),
  getDb: vi.fn(),
}));
const logRows = vi.hoisted(() => []);
vi.mock('../../../src/logging/loggerOptions.js', () => ({
  buildLoggerOptions: () => ({
    stream: new Writable({
      write(chunk, _encoding, done) {
        logRows.push(JSON.parse(chunk.toString()));
        done();
      },
    }),
  }),
}));

const ownerEmail = 'owner@example.test';
const accountEmail = 'developer@example.test';
const keysUrl = '/v1/admin/developer/keys';
const accessUrl = '/v1/admin/developer/access/' + encodeURIComponent(accountEmail.toUpperCase());
const revokeUrl = keysUrl + '/key-id';
const key = {
  key_id: 'key-id',
  account_email: accountEmail,
  name: 'CI',
  prefix: 'aimk_test000',
  scopes: ['chat', 'embeddings'],
  created_at: new Date('2026-12-01T00:00:00Z'),
  last_used_at: null,
  revoked_at: null,
};
const hash = 'test-only-key-hash';
const owner = { email: ownerEmail, status: 'active', role: 'owner', plan: 'free' };

describe('admin Developer API routes', () => {
  let app;
  let ready;
  let account;

  function send(method, url, payload, email = ownerEmail) {
    const headers = { authorization: 'Bearer ' + jwt.sign({ email }, config.jwtSecret) };
    return app.inject({ method, url, headers, payload });
  }

  beforeAll(async () => {
    app = buildServer({ isReady: () => ready });
    await app.ready();
  });
  afterAll(async () => { await app.close(); });

  beforeEach(() => {
    vi.resetAllMocks();
    logRows.length = 0;
    getDb.mockResolvedValue({
      collection(name) {
        expect(name).toBe('audit_log');
        return { insertOne: auditInsert };
      },
    });
    auditInsert.mockResolvedValue({ acknowledged: true });
    ready = true;
    config.developerApiEnabled = true;
    config.developerApiPublic = false;
    account = { email: accountEmail, role: 'user', status: 'active', plan: 'premium', developer_api_access: false };
    validateSession.mockImplementation(async token => ({
      valid: true, email: jwt.decode(token).email, sessionId: 'admin-console-session', client: 'web',
    }));
    getUser.mockImplementation(async email => email === ownerEmail ? owner : account);
    listAdminDeveloperKeys.mockResolvedValue([]);
    revokeDeveloperKey.mockResolvedValue({ ...key, revoked_at: new Date(), hash });
    setDeveloperApiAccess.mockImplementation(async (email, enabled) => {
      if (email !== account.email) return false;
      account.developer_api_access = enabled;
      return true;
    });
    createDeveloperKey.mockResolvedValue({ key: 'test-only-issued-key', record: key });
  });

  it('lists keys without hashes or slot internals, with each account plan and stored flag', async () => {
    listAdminDeveloperKeys.mockResolvedValue([{
      ...key, plan: 'premium', developer_api_access: false, hash, active_slot: 0, history: [{ hash }],
    }]);

    const response = await send('GET', keysUrl + '?email=DEVELOPER%40EXAMPLE.TEST&limit=5&skip=2');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      keys: [{ ...key, created_at: key.created_at.toISOString(), plan: 'premium', developer_api_access: false }],
      next_cursor: null,
    });
    expect(listAdminDeveloperKeys).toHaveBeenCalledExactlyOnceWith({ email: accountEmail, limit: 6, skip: 2, cursor: undefined });
    expect(auditInsert).toHaveBeenCalledExactlyOnceWith({
      actor_email: ownerEmail,
      created_at: expect.any(Date),
      action: 'developer_key.admin_list',
      target_email: accountEmail,
      meta: { limit: 5, skip: 2 },
    });
    expect(JSON.stringify(logRows)).not.toContain(hash);
  });

  it('defaults listing to a bounded page across accounts', async () => {
    expect((await send('GET', keysUrl)).json()).toEqual({ keys: [], next_cursor: null });
    expect(listAdminDeveloperKeys).toHaveBeenCalledExactlyOnceWith({ email: undefined, limit: 51, skip: 0, cursor: undefined });
    expect(auditInsert).toHaveBeenCalledWith(expect.objectContaining({ target_email: null }));
  });

  it('rejects unsupported pagination and a non-boolean allowlist value', async () => {
    for (const query of ['limit=0', 'limit=101', 'limit=3.5', 'skip=-1', 'skip=9007199254740992']) {
      expect((await send('GET', keysUrl + '?' + query)).statusCode).toBe(400);
    }
    for (const enabled of ['true', 1, null]) {
      expect((await send('PUT', accessUrl, { enabled })).statusCode).toBe(400);
    }
    expect(listAdminDeveloperKeys).not.toHaveBeenCalled();
    expect(setDeveloperApiAccess).not.toHaveBeenCalled();
    expect(auditInsert).not.toHaveBeenCalled();
  });

  it('revokes any account key, invalidates its hash and audits only its ID and prefix', async () => {
    const response = await send('DELETE', revokeUrl);

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect(revokeDeveloperKey).toHaveBeenCalledExactlyOnceWith({ accountEmail: null, keyId: key.key_id });
    expect(invalidateKey).toHaveBeenCalledExactlyOnceWith(hash);
    expect(invalidateKey.mock.invocationCallOrder[0]).toBeGreaterThan(revokeDeveloperKey.mock.invocationCallOrder[0]);
    expect(auditInsert).toHaveBeenCalledExactlyOnceWith({
      actor_email: ownerEmail,
      created_at: expect.any(Date),
      action: 'developer_key.admin_revoke',
      target_email: accountEmail,
      meta: { key_id: key.key_id, prefix: key.prefix },
    });
    expect(JSON.stringify(logRows)).not.toContain(hash);
  });

  it('grants beta access so a premium user without prior keys can create a key', async () => {
    expect((await send('POST', '/v1/developer/keys', { name: 'CI' }, accountEmail)).statusCode).toBe(403);
    const response = await send('PUT', accessUrl, { enabled: true });

    expect(response.statusCode).toBe(204);
    expect(setDeveloperApiAccess).toHaveBeenCalledExactlyOnceWith(accountEmail, true);
    expect(invalidateAccount).toHaveBeenCalledExactlyOnceWith(accountEmail);
    expect(invalidateAccount.mock.invocationCallOrder[0]).toBeGreaterThan(setDeveloperApiAccess.mock.invocationCallOrder[0]);
    expect(auditInsert).toHaveBeenCalledExactlyOnceWith({
      actor_email: ownerEmail,
      created_at: expect.any(Date),
      action: 'developer_key.admin_access',
      target_email: accountEmail,
      meta: { enabled: true },
    });
    expect((await send('POST', '/v1/developer/keys', { name: 'CI' }, accountEmail)).statusCode).toBe(201);
  });

  it('supports revoking beta access and leaves a free account on its plan', async () => {
    account.plan = 'free';
    expect((await send('PUT', accessUrl, { enabled: true })).statusCode).toBe(204);
    expect((await send('POST', '/v1/developer/keys', { name: 'CI' }, accountEmail)).statusCode).toBe(403);
    expect((await send('PUT', accessUrl, { enabled: false })).statusCode).toBe(204);
    expect(account).toMatchObject({ plan: 'free', developer_api_access: false });
    expect(setDeveloperApiAccess).toHaveBeenLastCalledWith(accountEmail, false);
    expect(invalidateAccount).toHaveBeenCalledTimes(2);
  });

  it('returns 404 for an unavailable key or account without invalidation', async () => {
    revokeDeveloperKey.mockResolvedValueOnce(null);
    setDeveloperApiAccess.mockResolvedValueOnce(false);

    expect((await send('DELETE', revokeUrl)).statusCode).toBe(404);
    expect((await send('PUT', accessUrl, { enabled: true })).statusCode).toBe(404);
    expect(invalidateKey).not.toHaveBeenCalled();
    expect(invalidateAccount).not.toHaveBeenCalled();
    expect(auditInsert).not.toHaveBeenCalled();
  });

  it.each(['user', 'admin'])('denies every operation for the %s role', async role => {
    account.role = role;

    expect((await send('GET', keysUrl, undefined, accountEmail)).statusCode).toBe(403);
    expect((await send('DELETE', revokeUrl, undefined, accountEmail)).statusCode).toBe(403);
    expect((await send('PUT', accessUrl, { enabled: true }, accountEmail)).statusCode).toBe(403);
    expect(listAdminDeveloperKeys).not.toHaveBeenCalled();
    expect(revokeDeveloperKey).not.toHaveBeenCalled();
    expect(setDeveloperApiAccess).not.toHaveBeenCalled();
    expect(auditInsert).not.toHaveBeenCalled();
  });

  it.each([true, false])('returns 404 before authentication or readiness when disabled (ready=%s)', async serviceReady => {
    ready = serviceReady;
    config.developerApiEnabled = false;
    for (const [method, url] of [['GET', keysUrl], ['DELETE', revokeUrl], ['PUT', accessUrl]]) {
      expect((await app.inject({ method, url })).statusCode).toBe(404);
      expect((await app.inject({ method, url: url + '?limit=0' })).statusCode).toBe(404);
    }
    expect(validateSession).not.toHaveBeenCalled();
    expect(auditInsert).not.toHaveBeenCalled();
  });

  it('returns readiness before owner authentication when enabled and starting', async () => {
    ready = false;
    for (const [method, url] of [['GET', keysUrl], ['DELETE', revokeUrl], ['PUT', accessUrl]]) {
      const response = await app.inject({ method, url });
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe('SERVICE_STARTING');
    }
    expect(validateSession).not.toHaveBeenCalled();
  });

  it.each([
    [listAdminDeveloperKeys, 'GET', keysUrl, undefined, 500],
    [revokeDeveloperKey, 'DELETE', revokeUrl, undefined, 500],
    [setDeveloperApiAccess, 'PUT', accessUrl, { enabled: true }, 500],
    [getUser, 'GET', keysUrl, undefined, 503],
  ])('keeps storage error details out of HTTP and request logs', async (storage, method, url, payload, status) => {
    storage.mockRejectedValueOnce(Object.assign(new Error('duplicate key: ' + hash), { keyValue: { hash } }));

    const response = await send(method, url, payload);

    expect(response.statusCode).toBe(status);
    expect(response.body).not.toContain(hash);
    expect(JSON.stringify(logRows)).not.toContain(hash);
    expect(auditInsert).not.toHaveBeenCalled();
  });


  it.each([
    ['GET', keysUrl, undefined, 200, null],
    ['DELETE', revokeUrl, undefined, 204, invalidateKey],
    ['PUT', accessUrl, { enabled: true }, 204, invalidateAccount],
  ])('waits for the audit insert on %s while allowing mutation invalidation to start', async (method, url, payload, status, invalidate) => {
    const auditStarted = Promise.withResolvers();
    const releaseAudit = Promise.withResolvers();
    auditInsert.mockImplementationOnce(() => {
      auditStarted.resolve();
      return releaseAudit.promise;
    });
    let finished = false;
    const pending = send(method, url, payload).then(response => {
      finished = true;
      return response;
    });

    try {
      expect(await Promise.race([
        auditStarted.promise.then(() => 'audit started'),
        pending.then(() => 'response sent'),
      ])).toBe('audit started');
      await new Promise(resolve => setImmediate(resolve));
      expect(finished).toBe(false);
      if (invalidate) expect(invalidate).toHaveBeenCalledOnce();
    } finally {
      releaseAudit.resolve();
    }

    expect((await pending).statusCode).toBe(status);
  });

  it('fails a list with a generic error if its audit insert rejects', async () => {
    listAdminDeveloperKeys.mockResolvedValueOnce([key]);
    auditInsert.mockRejectedValueOnce(new Error('audit insert failed: ' + hash));

    const response = await send('GET', keysUrl);

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'Developer API admin request failed', code: 'INTERNAL_ERROR' });
    expect(JSON.stringify(logRows)).not.toContain(hash);
  });

  it.each([
    ['DELETE', revokeUrl, undefined, revokeDeveloperKey, invalidateKey, hash],
    ['PUT', accessUrl, { enabled: false }, setDeveloperApiAccess, invalidateAccount, accountEmail],
  ])('preserves a committed %s and invalidates its cache when the audit insert rejects', async (method, url, payload, update, invalidate, target) => {
    auditInsert.mockRejectedValueOnce(new Error('audit insert failed: ' + hash));

    const response = await send(method, url, payload);

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect(auditInsert).toHaveBeenCalledOnce();
    expect(auditInsert.mock.invocationCallOrder[0]).toBeGreaterThan(update.mock.invocationCallOrder[0]);
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(target);
    expect(logRows).toContainEqual(expect.objectContaining({
      level: 40,
      msg: '[Developer API] Admin audit insert failed after update',
    }));
    expect(JSON.stringify(logRows)).not.toContain(hash);
  });
  it.each([
    [invalidateKey, 'DELETE', revokeUrl, undefined, 202],
    [invalidateAccount, 'PUT', accessUrl, { enabled: true }, 204],
  ])('writes a static warning and reports unconfirmed revocation propagation when needed', async (invalidate, method, url, payload, expected) => {
    invalidate.mockRejectedValueOnce(new Error('cache error: ' + hash));

    const response = await send(method, url, payload);

    expect(response.statusCode).toBe(expected);
    if (expected === 202) expect(response.json()).toEqual({ revoked: true, cache_invalidation: 'unconfirmed' });
    expect(auditInsert).toHaveBeenCalledOnce();
    expect(logRows).toContainEqual(expect.objectContaining({ level: 40, msg: expect.stringContaining('cache invalidation failed') }));
    expect(JSON.stringify(logRows)).not.toContain(hash);
  });
});
