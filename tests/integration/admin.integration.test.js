import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { buildTestServer, makeToken, makeAdminToken, makeOwnerToken } from './helpers/setup.js';
import { resolveRawKey, removeKey, disableKey, enableKey } from '../../src/redis/keyPool.js';
import { generateContent } from '../../src/services/gemini.js';

let app;

beforeAll(async () => { app = await buildTestServer(); });
afterAll(async () => { await app.close(); });

// ═══════════════════════════════════════════════════════════════════════════════
// 8. ADMIN ROUTES — role-based access control
// ═══════════════════════════════════════════════════════════════════════════════
describe('Admin Routes Integration', () => {
  const userToken = makeToken({ email: 'user@test.com', role: 'user' });
  const adminToken = makeAdminToken();
  const ownerToken = makeOwnerToken();

  it('allows only the owner to import, list or test shared gateway or legacy credentials', async () => {
    const headers = { authorization: `Bearer ${adminToken}` };
    const importResponse = await app.inject({
      method: 'POST', url: '/v1/keys/gateway/bulk-add', headers,
      payload: { keys: ['AIzaHealthyGatewayKey123'] },
    });
    const legacyImportResponse = await app.inject({
      method: 'POST', url: '/v1/keys/legacy/bulk-add', headers,
      payload: { keys: ['AIzaHealthyLegacyKey1234'] },
    });
    const inventoryResponse = await app.inject({ method: 'GET', url: '/v1/keys/gateway', headers });
    const testResponse = await app.inject({ method: 'POST', url: '/v1/keys/gateway/test', headers,
      payload: { credential_ids: ['11111111-1111-4111-8111-111111111111'] } });
    const enableResponse = await app.inject({ method: 'PATCH', url: '/v1/keys/gateway/11111111-1111-4111-8111-111111111111/enable', headers });
    const disableResponse = await app.inject({ method: 'PATCH', url: '/v1/keys/gateway/11111111-1111-4111-8111-111111111111/disable', headers });
    const deleteResponse = await app.inject({ method: 'POST', url: '/v1/keys/gateway/bulk-delete', headers,
      payload: { credential_ids: ['11111111-1111-4111-8111-111111111111'] } });
    const statsResponse = await app.inject({ method: 'GET', url: '/v1/keys/gateway/11111111-1111-4111-8111-111111111111/stats', headers });
    expect(importResponse.statusCode).toBe(403);
    expect(legacyImportResponse.statusCode).toBe(403);
    expect(inventoryResponse.statusCode).toBe(403);
    expect(testResponse.statusCode).toBe(403);
    expect(enableResponse.statusCode).toBe(403);
    expect(disableResponse.statusCode).toBe(403);
    expect(deleteResponse.statusCode).toBe(403);
    expect(statsResponse.statusCode).toBe(403);
  });

  describe('credential test and deletion endpoints', () => {
    const masked = 'AIza…abcdef…6789';
    const auth = { authorization: `Bearer ${ownerToken}` };

    it('retires raw credential ingestion and probing from the public API', async () => {
      for (const [url, payload] of [
        ['/v1/keys', { keys: ['raw-secret-key'] }],
        ['/v1/debug/test-key', { key: 'raw-secret-key', model: 'test-model' }],
      ]) {
        const res = await app.inject({ method: 'POST', url, headers: auth, payload });
        expect(res.statusCode).toBe(410);
        expect(res.json()).toMatchObject({ code: 'OPERATOR_PROVISIONING_REQUIRED' });
        expect(res.body).not.toContain('raw-secret-key');
      }
    });

    it('tests a stored masked key without returning the raw credential', async () => {
      vi.mocked(generateContent).mockResolvedValueOnce({ status: 200 });
      const res = await app.inject({ method: 'POST', url: `/v1/keys/${encodeURIComponent(masked)}/test`, headers: auth, payload: { model: 'test-model' } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, model: 'test-model', status: 200 });
      expect(res.body).not.toContain('test-key-123456789');
    });

    it('quarantines leaked keys identified by a test', async () => {
      vi.mocked(generateContent).mockResolvedValueOnce({ status: 403, data: { error: { message: 'API key reported as leaked: test-key-123456789' } } });
      const res = await app.inject({ method: 'POST', url: `/v1/keys/${encodeURIComponent(masked)}/test`, headers: auth, payload: {} });
      expect(res.json()).toMatchObject({ ok: false, reason: 'key_leaked' });
      expect(disableKey).toHaveBeenCalledWith('test-key-123456789', 'key_leaked');
      expect(res.body).not.toContain('test-key-123456789');
    });

    it('keeps the key active when a 403 only identifies a model permission problem', async () => {
      vi.mocked(disableKey).mockClear();
      vi.mocked(generateContent).mockResolvedValueOnce({ status: 403, data: { error: { message: 'This model is restricted' } } });
      const res = await app.inject({ method: 'POST', url: `/v1/keys/${encodeURIComponent(masked)}/test`, headers: auth, payload: {} });
      expect(res.json()).toMatchObject({ ok: false, reason: null, category: 'inconclusive' });
      expect(disableKey).not.toHaveBeenCalled();
    });

    it('returns 404 for an unknown masked key', async () => {
      vi.mocked(resolveRawKey).mockResolvedValueOnce(null);
      const res = await app.inject({ method: 'POST', url: `/v1/keys/${encodeURIComponent(masked)}/test`, headers: auth, payload: {} });
      expect(res.statusCode).toBe(404);
    });

    it('bulk tests keys and summarizes detected categories', async () => {
      const other = 'AIza…123456…7890';
      vi.mocked(generateContent)
        .mockResolvedValueOnce({ status: 200 })
        .mockResolvedValueOnce({ status: 403, data: { error: { message: 'Blocked', details: [{ reason: 'API_KEY_IP_ADDRESS_BLOCKED' }] } } });
      const res = await app.inject({ method: 'POST', url: '/v1/keys/bulk-test', headers: auth, payload: { keys: [masked, other], model: 'test-model' } });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.summary).toEqual({ healthy: 1, restricted: 1 });
      expect(body.results.map(r => r.key)).toEqual([masked, other]);
      expect(disableKey).toHaveBeenCalledWith('test-key-123456789', 'key_restricted');
      expect(res.body).not.toContain('test-key-123456789');
    });

    it('rejects oversized or raw-key bulk test requests', async () => {
      for (const keys of [Array.from({ length: 101 }, (_, i) => `AIza…${String(i).padStart(6, 'a')}…7890`), ['raw-secret-key']]) {
        const res = await app.inject({ method: 'POST', url: '/v1/keys/bulk-test', headers: auth, payload: { keys } });
        expect(res.statusCode).toBe(400);
      }
    });

    it('bulk enable skips quarantined keys without failing the batch', async () => {
      const quarantined = Object.assign(new Error('quarantined'), { code: 'KEY_QUARANTINED', statusCode: 409 });
      vi.mocked(enableKey).mockResolvedValueOnce(undefined).mockRejectedValueOnce(quarantined);
      const other = 'AIza…123456…7890';
      const res = await app.inject({ method: 'POST', url: '/v1/keys/bulk-enable', headers: auth, payload: { keys: [masked, other] } });
      expect(res.statusCode).toBe(200);
      expect(res.json().results).toEqual([
        { key: masked, status: 'enabled' },
        { key: other, status: 'skipped', error: 'quarantined' },
      ]);
    });

    it('rejects model path injection', async () => {
      const res = await app.inject({ method: 'POST', url: `/v1/keys/${encodeURIComponent(masked)}/test`, headers: auth, payload: { model: '../invalid?key=secret' } });
      expect(res.statusCode).toBe(400);
    });

    it('deletes selected masked credentials and reports partial failures', async () => {
      vi.mocked(removeKey).mockResolvedValueOnce({ removed: true }).mockRejectedValueOnce(new Error('database unavailable'));
      const other = 'AIza…123456…7890';
      const res = await app.inject({ method: 'POST', url: '/v1/keys/bulk-delete', headers: auth, payload: { keys: [masked, other] } });
      expect(res.statusCode).toBe(200);
      expect(res.json().results).toEqual([{ key: masked, removed: true }, { key: other, removed: false, error: 'Deletion failed; retry this key' }]);
    });

    it('rejects empty, duplicate, oversized, and raw-key deletion requests', async () => {
      for (const keys of [[], [masked, masked], Array(101).fill(masked), ['raw-secret-key']]) {
        const res = await app.inject({ method: 'POST', url: '/v1/keys/bulk-delete', headers: auth, payload: { keys } });
        expect(res.statusCode).toBe(400);
      }
    });

    it('rejects non-owner and unauthenticated access to both operations', async () => {
      for (const token of [userToken, adminToken, null]) {
        for (const url of ['/v1/keys/bulk-delete', `/v1/keys/${encodeURIComponent(masked)}/test`]) {
          const res = await app.inject({ method: 'POST', url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: url.endsWith('/test') ? {} : { keys: [masked] } });
          expect(res.statusCode).toBe(token ? 403 : 401);
        }
      }
    });
  });

  // ── Admin-only routes (requireAdmin) ────────────────────────────────────────
  const adminRoutes = [
    { method: 'GET', url: '/v1/users', desc: 'list users' },
    { method: 'GET', url: '/v1/users/stats', desc: 'user stats' },
    { method: 'GET', url: '/v1/tickets/stats', desc: 'ticket stats' },
  ];

  describe('admin-only routes reject regular users with 403', () => {
    for (const { method, url, desc } of adminRoutes) {
      it(`${method} ${url} (${desc}) → 403 for user role`, async () => {
        const res = await app.inject({
          method,
          url,
          headers: { authorization: `Bearer ${userToken}` },
        });
        expect(res.statusCode).toBe(403);
        const body = res.json();
        expect(body).toHaveProperty('error');
        expect(body).toHaveProperty('code', 'FORBIDDEN');
      });
    }
  });

  describe('admin-only routes accept admin role with 200', () => {
    for (const { method, url, desc } of adminRoutes) {
      it(`${method} ${url} (${desc}) → 200 for admin role`, async () => {
        const res = await app.inject({
          method,
          url,
          headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(res.statusCode).toBe(200);
      });
    }
  });

  // ── Owner-only routes (requireOwner) ──────────────────────────────────────
  const ownerRoutes = [
    { method: 'GET', url: '/v1/keys', desc: 'list keys' },
    { method: 'GET', url: '/v1/models', desc: 'model health' },
    { method: 'GET', url: '/v1/models/config', desc: 'model config' },
    { method: 'GET', url: '/v1/errors', desc: 'error logs' },
    { method: 'GET', url: '/v1/analytics/time-series', desc: 'time series' },
  ];

  describe('owner-only routes reject admin with 403', () => {
    for (const { method, url, desc } of ownerRoutes) {
      it(`${method} ${url} (${desc}) → 403 for admin role`, async () => {
        const res = await app.inject({
          method,
          url,
          headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(res.statusCode).toBe(403);
      });
    }
  });

  describe('owner-only routes accept owner with 200', () => {
    for (const { method, url, desc } of ownerRoutes) {
      it(`${method} ${url} (${desc}) → 200 for owner role`, async () => {
        const res = await app.inject({
          method,
          url,
          headers: { authorization: `Bearer ${ownerToken}` },
        });
        expect(res.statusCode).toBe(200);
      });
    }
  });

  describe('owner-only routes reject regular users with 403', () => {
    for (const { method, url, desc } of ownerRoutes) {
      it(`${method} ${url} (${desc}) → 403 for user role`, async () => {
        const res = await app.inject({
          method,
          url,
          headers: { authorization: `Bearer ${userToken}` },
        });
        expect(res.statusCode).toBe(403);
      });
    }
  });
});
