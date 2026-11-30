import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildTestServer } from './helpers/setup.js';
import { getDb } from '../../src/db/client.js';

let app;

beforeAll(async () => { app = await buildTestServer(); });
afterAll(async () => { await app.close(); });

// ═══════════════════════════════════════════════════════════════════════════════
// 7. HEALTH ENDPOINT — response shape
// ═══════════════════════════════════════════════════════════════════════════════
describe('Health Integration', () => {

  describe('GET /health', () => {
    it('should return { status: "ok" } without auth', async () => {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toEqual({ status: 'ok' });
    });
  });

  describe('GET /health/deep', () => {
    it('should return dependency readiness without auth', async () => {
      vi.mocked(getDb).mockResolvedValueOnce({ command: async () => ({ ok: 1 }) });
      const res = await app.inject({ method: 'GET', url: '/health/deep' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toEqual({ status: 'ok', redis: 'ok', mongo: 'ok' });
    });
  });
});
