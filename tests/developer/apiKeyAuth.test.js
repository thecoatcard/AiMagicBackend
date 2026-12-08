import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiKeyAuth } from '../../src/developer/apiKeyAuth.js';
import { generateApiKey, hashApiKey } from '../../src/developer/apiKeys.js';
import { buildLoggerOptions } from '../../src/logging/loggerOptions.js';
import { serializeRequestForLog } from '../../src/logging/requestSerializer.js';

const { getDb, getRedis, lookupKey } = vi.hoisted(() => ({
  getDb: vi.fn(), getRedis: vi.fn(), lookupKey: vi.fn(),
}));
vi.mock('../../src/config.js', () => ({ config: { developerKeyPepper: 'unit-test-pepper' } }));
vi.mock('../../src/db/client.js', () => ({ getDb }));
vi.mock('../../src/redis/client.js', () => ({ getRedis }));
vi.mock('../../src/developer/keyCache.js', () => ({ lookupKey }));

const key = generateApiKey();
const email = 'developer@example.com';
const validKey = {
  accountEmail: email,
  keyId: 'key-one',
  scopes: ['chat'],
  revoked: false,
  account: { plan: 'premium', role: 'user', status: 'active', developerApiAccess: true },
};

describe('apiKeyAuth', () => {
  let app;
  let log;
  let set;
  let updateOne;

  beforeEach(() => {
    vi.resetAllMocks();
    set = vi.fn().mockResolvedValue('OK');
    updateOne = vi.fn().mockResolvedValue({ modifiedCount: 1 });
    getRedis.mockReturnValue({ set, status: 'ready' });
    getDb.mockResolvedValue({ collection: () => ({ updateOne }) });
    lookupKey.mockResolvedValue(validKey);

    log = '';
    const stream = new Writable({
      write(chunk, encoding, callback) {
        log += chunk.toString();
        callback();
      },
    });
    app = Fastify({ logger: { ...buildLoggerOptions({ env: 'production' }), stream } });
    app.get('/api/v1/test', { preHandler: apiKeyAuth }, request => ({
      developer: request.developer, user: request.user,
    }));
  });
  afterEach(() => app.close());

  const requestOptions = (value = key) => ({
    url: '/api/v1/test', headers: { authorization: 'Bearer ' + value },
  });

  it('returns 401 in OpenAI shape when the key is missing', async () => {
    const response = await app.inject('/api/v1/test');
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: {
        message: expect.any(String), type: 'authentication_error', code: 'invalid_api_key', param: null,
      },
    });
    expect(lookupKey).not.toHaveBeenCalled();
  });

  it('does not accept a session JWT on /api/v1', async () => {
    const response = await app.inject(requestOptions('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.WR6OR-OEsPT'));
    expect(response.statusCode).toBe(401);
    expect(lookupKey).not.toHaveBeenCalled();
  });

  it('looks up the HMAC and rejects an unknown developer key', async () => {
    lookupKey.mockResolvedValueOnce(null);
    const response = await app.inject(requestOptions());
    expect(response.statusCode).toBe(401);
    expect(lookupKey).toHaveBeenCalledWith(hashApiKey(key));
  });

  it('returns 403 key_revoked for a revoked key', async () => {
    lookupKey.mockResolvedValueOnce({ ...validKey, revoked: true });
    const response = await app.inject(requestOptions());
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toMatchObject({ type: 'permission_error', code: 'key_revoked' });
    expect(set).not.toHaveBeenCalled();
  });

  it.each([{ plan: 'free' }, { status: 'blocked' }, { developerApiAccess: false }])(
    'returns 403 premium_required when account access is denied (%j)', async policy => {
      lookupKey.mockResolvedValueOnce({ ...validKey, account: { ...validKey.account, ...policy } });
      const response = await app.inject(requestOptions());
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toMatchObject({ type: 'permission_error', code: 'premium_required' });
      expect(set).not.toHaveBeenCalled();
    },
  );

  it('sets account-scoped request identities for a valid key', async () => {
    const response = await app.inject(requestOptions());
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      developer: { keyId: validKey.keyId, accountEmail: email, scopes: validKey.scopes },
      user: {
        email, role: 'user', plan: 'premium', product: 'api', sessionVersion: 'v2',
        installationId: 'api-' + createHash('sha256').update(email).digest('hex').slice(0, 32),
        apiKeyId: validKey.keyId,
      },
    });
  });

  it('shares the normalized installation id between keys for the same account', async () => {
    lookupKey.mockResolvedValueOnce({ ...validKey, keyId: 'key-two', accountEmail: email.toUpperCase() });
    const second = await app.inject(requestOptions(generateApiKey()));
    const first = await app.inject(requestOptions());
    expect(first.json().user.installationId).toBe(second.json().user.installationId);
    expect(first.json().user.apiKeyId).not.toBe(second.json().user.apiKeyId);
    expect(second.json().user.email).toBe(email);
  });

  it('records last use for the current key once per Redis guard window', async () => {
    set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    await app.inject(requestOptions());
    await app.inject(requestOptions());
    expect(set.mock.calls).toEqual([
      ['developer:last-used:key-one', '1', 'NX', 'EX', 60],
      ['developer:last-used:key-one', '1', 'NX', 'EX', 60],
    ]);
    expect(updateOne).toHaveBeenCalledExactlyOnceWith(
      { key_id: validKey.keyId }, { $max: { last_used_at: expect.any(Date) } },
    );
  });

  it('authenticates without waiting for the last-use operation', async () => {
    let releaseGuard;
    set.mockReturnValueOnce(new Promise(resolve => { releaseGuard = resolve; }));
    try {
      const response = await app.inject(requestOptions());
      expect(response.statusCode).toBe(200);
      expect(updateOne).not.toHaveBeenCalled();
    } finally {
      releaseGuard?.(null);
    }
  });

  it('never logs or echoes the key when a cold Redis operation fails', async () => {
    getRedis.mockImplementationOnce(() => { throw new Error(key); });
    const response = await app.inject(requestOptions());
    expect(response.statusCode).toBe(200);
    expect(log).toContain(validKey.keyId);
    expect(log).not.toContain('aim_live_');
    expect(response.body).not.toContain(key);
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('does not expose lookup errors or bearer credentials', async () => {
    lookupKey.mockRejectedValueOnce(new Error(key));
    const response = await app.inject(requestOptions());
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatchObject({ type: 'api_error', code: 'service_unavailable' });
    expect(response.body).not.toContain(key);
    expect(log).not.toContain('aim_live_');
  });

  it('never includes the key in real request logs', async () => {
    const host = key + '.example.com';
    const response = await app.inject({
      ...requestOptions(), url: '/api/v1/test?key=' + key, headers: { ...requestOptions().headers, host },
    });
    const line = JSON.stringify(serializeRequestForLog({
      method: 'GET', url: '/api/v1/' + key, headers: { authorization: 'Bearer ' + key, host },
    }));
    const { req } = log.trim().split('\n').map(JSON.parse).find(record => record.req);
    expect(req.url).toBe('/api/v1/test?key=REDACTED');
    expect(req.host).toBe('REDACTED.example.com');
    expect(line).not.toContain('aim_live_');
    expect(log).not.toContain('aim_live_');
    expect(response.body).not.toContain(key);
  });
});
