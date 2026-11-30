import jwt from 'jsonwebtoken';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTestServer, makeAdminToken, makeOwnerToken, mockRedis, JWT_SECRET } from './helpers/setup.js';
import { getUser } from '../../src/db/users.js';
import { authenticate } from '../../src/auth/middleware.js';

const ORIGIN = 'http://localhost:3001';
const NONCE = 'support-tab-nonce-12345';
const GRANT_PATH = '/v1/users/user%40test.com/impersonation-grant';
const EXCHANGE_PATH = '/auth/impersonation/exchange';
const initialGetUser = vi.mocked(getUser).getMockImplementation();
let app;
let grants;
let sessions;

beforeAll(async () => { app = await buildTestServer(); });
afterAll(async () => { await app.close(); });
beforeEach(() => {
  grants = new Map();
  sessions = new Set();
  vi.mocked(getUser).mockImplementation(initialGetUser);
  mockRedis.zscore.mockResolvedValue('active');
  mockRedis.set.mockImplementation(async (key, value) => {
    if (key.startsWith('auth:support-grant:')) grants.set(key, value);
    if (key.startsWith('auth:support-session:')) sessions.add(key);
    return 'OK';
  });
  mockRedis.get.mockImplementation(async key => key.startsWith('auth:support-session:') && sessions.has(key) ? '1' : null);
  mockRedis.del.mockImplementation(async key => sessions.delete(key) ? 1 : 0);
  mockRedis.eval.mockImplementation(async (_script, _keysCount, key) => {
    const value = grants.get(key) ?? null;
    grants.delete(key);
    return value;
  });
});
afterEach(() => {
  vi.mocked(getUser).mockImplementation(initialGetUser);
  mockRedis.zscore.mockResolvedValue(Date.now().toString());
  mockRedis.set.mockResolvedValue('OK');
  mockRedis.get.mockResolvedValue(null);
  mockRedis.del.mockResolvedValue(1);
  mockRedis.eval.mockResolvedValue([1, 60]);
});

async function issueGrant({ token = makeOwnerToken(), origin = ORIGIN, nonce = NONCE } = {}) {
  return app.inject({
    method: 'POST',
    url: GRANT_PATH,
    headers: { authorization: `Bearer ${token}`, origin },
    payload: { tab_nonce: nonce },
  });
}

async function exchange(grant, { origin = ORIGIN, nonce = NONCE } = {}) {
  return app.inject({
    method: 'POST',
    url: EXCHANGE_PATH,
    headers: { origin },
    payload: { grant, tab_nonce: nonce },
  });
}

describe('browser support impersonation', () => {
  it('serves the configured web origin through CORS preflight', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: EXCHANGE_PATH,
      headers: {
        origin: ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,authorization',
      },
    });

    expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
  });

  it('issues one-use grants to an active owner and returns a bounded read-only token', async () => {
    const denied = await issueGrant({ token: makeAdminToken() });
    expect(denied.statusCode).toBe(403);

    const issued = await issueGrant();
    expect(issued.statusCode).toBe(200);
    expect(issued.json().expires_in).toBe(60);
    expect(issued.json().grant).toEqual(expect.any(String));
    expect(grants.size).toBe(1);
    expect([...grants.keys()][0]).not.toContain(issued.json().grant);

    const result = await exchange(issued.json().grant);
    expect(result.statusCode).toBe(200);
    const body = result.json();
    expect(body.impersonating).toBe('user@test.com');
    expect(body.expires_in).toBe(900);
    expect(body).not.toHaveProperty('actorEmail');
    const claims = jwt.verify(body.token, JWT_SECRET);
    expect(claims).toMatchObject({
      email: 'user@test.com',
      impersonated: true,
      impersonator: 'owner@test.com',
      impersonatorSessionId: 'test-session-id-abc123',
      supportSession: true,
    });
    expect(claims.exp - claims.iat).toBe(900);

    const read = await app.inject({
      method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${body.token}` },
    });
    expect(read.statusCode).toBe(200);
    const write = await app.inject({
      method: 'POST', url: '/v1/generate',
      headers: { authorization: `Bearer ${body.token}` },
      payload: { prompt: 'must not run' },
    });
    expect(write.statusCode).toBe(403);
    expect(write.json().code).toBe('IMPERSONATION_READ_ONLY');

    const replay = await exchange(issued.json().grant);
    expect(replay.statusCode).toBe(401);
    expect(replay.json().code).toBe('UNAUTHORIZED');
  });

  it('rejects wrong origin and nonce, consuming a grant after a wrong nonce', async () => {
    expect((await issueGrant({ origin: 'https://evil.example' })).statusCode).toBe(403);
    const issued = await issueGrant();
    const grant = issued.json().grant;
    expect((await exchange(grant, { origin: 'https://evil.example' })).statusCode).toBe(401);
    expect((await exchange(grant, { nonce: 'different-tab-nonce-12345' })).statusCode).toBe(401);
    expect((await exchange(grant)).statusCode).toBe(401);
  });

  it('fails closed when the owner session is revoked before grant or exchange', async () => {
    mockRedis.zscore.mockResolvedValueOnce(null);
    expect((await issueGrant()).statusCode).toBe(403);

    const issued = await issueGrant();
    mockRedis.zscore.mockResolvedValueOnce(null);
    expect((await exchange(issued.json().grant)).statusCode).toBe(401);
  });

  it('fails closed when owner or target is blocked before exchange or later reads', async () => {
    const first = await issueGrant();
    vi.mocked(getUser).mockImplementation(async email => {
      const user = await initialGetUser(email);
      return email === 'owner@test.com' ? { ...user, status: 'blocked' } : user;
    });
    expect((await exchange(first.json().grant)).statusCode).toBe(401);

    vi.mocked(getUser).mockImplementation(initialGetUser);
    const second = await issueGrant();
    vi.mocked(getUser).mockImplementation(async email => {
      const user = await initialGetUser(email);
      return email === 'user@test.com' ? { ...user, status: 'blocked' } : user;
    });
    expect((await exchange(second.json().grant)).statusCode).toBe(401);

    vi.mocked(getUser).mockImplementation(initialGetUser);
    const third = await issueGrant();
    const token = (await exchange(third.json().grant)).json().token;
    vi.mocked(getUser).mockImplementation(async email => {
      const user = await initialGetUser(email);
      return email === 'user@test.com' ? { ...user, status: 'blocked' } : user;
    });
    const read = await app.inject({
      method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${token}` },
    });
    expect(read.statusCode).toBe(401);
  });

  it('revokes an issued support token when the owner session ends', async () => {
    const issued = await issueGrant();
    const token = (await exchange(issued.json().grant)).json().token;
    mockRedis.zscore.mockResolvedValueOnce(null);
    const read = await app.inject({
      method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${token}` },
    });
    expect(read.statusCode).toBe(401);
    expect(read.json().code).toBe('UNAUTHORIZED');
  });

  it('rejects a support token in a query string', async () => {
    const issued = await issueGrant();
    const token = (await exchange(issued.json().grant)).json().token;
    const read = await app.inject({
      method: 'GET', url: `/v1/users/me?token=${encodeURIComponent(token)}`,
    });
    expect(read.statusCode).toBe(403);
    expect(read.json().code).toBe('FORBIDDEN');
  });

  it('revokes only the support tab session', async () => {
    const issued = await issueGrant();
    const token = (await exchange(issued.json().grant)).json().token;
    const revoked = await app.inject({
      method: 'POST', url: '/auth/impersonation/revoke', headers: { authorization: `Bearer ${token}` },
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toEqual({ revoked: true });
    const read = await app.inject({
      method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${token}` },
    });
    expect(read.statusCode).toBe(401);
  });

  it('rejects support sessions for new AI routes even on read methods', async () => {
    const issued = await issueGrant();
    const token = (await exchange(issued.json().grant)).json().token;
    const reply = { status: vi.fn().mockReturnThis(), send: vi.fn() };
    await authenticate({
      method: 'GET',
      url: '/v1/ai/models',
      headers: { authorization: `Bearer ${token}` },
      query: {},
    }, reply);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith({ error: 'Support sessions cannot use AI', code: 'FORBIDDEN' });
  });

  it('rejects query tokens for new AI routes for ordinary users too', async () => {
    const reply = { status: vi.fn().mockReturnThis(), send: vi.fn() };
    await authenticate({
      method: 'GET',
      url: '/v1/ai/models?token=ordinary-user-token',
      headers: {},
      query: { token: makeOwnerToken() },
    }, reply);
    expect(reply.status).toHaveBeenCalledWith(401);
    expect(reply.send).toHaveBeenCalledWith({
      error: 'Query tokens are not accepted on AI routes',
      code: 'UNAUTHORIZED',
    });
  });
});
