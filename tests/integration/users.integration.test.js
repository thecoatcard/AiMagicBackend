import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { buildTestServer, makeAdminToken, makeToken } from './helpers/setup.js';

let app;

beforeAll(async () => { app = await buildTestServer(); });
afterAll(async () => { await app.close(); });

// ═══════════════════════════════════════════════════════════════════════════════
// 4. USER PROFILE — GET /v1/users/me response shape
// ═══════════════════════════════════════════════════════════════════════════════
describe('User Profile Integration', () => {
  const token = makeToken();
  const headers = { authorization: `Bearer ${token}` };

  it.each(['user+tag@example.test', 'user%label@example.test', 'user%41@example.test'])(
    'preserves the exact account identifier %s through Fastify routing', async email => {
      const response = await app.inject({
        method: 'GET', url: '/v1/users/' + encodeURIComponent(email),
        headers: { authorization: 'Bearer ' + makeAdminToken() },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().email).toBe(email);
    },
  );


  it('protects the draft save from unauthenticated and ordinary-account requests', async () => {
    const payload = {
      expected: { plan: 'free', role: 'user', premium_expires_at: null, max_requests_per_min: 60, max_requests_per_day: null },
      changes: { limits: { max_requests_per_min: 80 } },
    };
    const url = '/v1/users/user%2Btag%40example.test/draft';
    expect((await app.inject({ method: 'PATCH', url, payload })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PATCH', url, headers, payload })).statusCode).toBe(403);
  });

  describe('GET /v1/users/me', () => {
    it('should return user document with expected shape', async () => {
      const res = await app.inject({ method: 'GET', url: '/v1/users/me', headers });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      // Frontend User type fields
      expect(body).toHaveProperty('email');
      expect(body).toHaveProperty('role');
      expect(body).toHaveProperty('status');
      expect(body).toHaveProperty('plan');
      expect(typeof body.email).toBe('string');
      expect(['user', 'admin', 'owner']).toContain(body.role);
      expect(['active', 'blocked']).toContain(body.status);
      expect(['free', 'premium']).toContain(body.plan);
    });

    it('should return the authenticated user email', async () => {
      const token = makeToken({ email: 'specific@test.com' });
      const res = await app.inject({
        method: 'GET',
        url: '/v1/users/me',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.email).toBe('specific@test.com');
    });
  });
});
