import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const counts = vi.hoisted(() => vi.fn());
vi.mock('../../src/db/credentials.js', async importOriginal => ({
  ...await importOriginal(), getGatewayKeyHealthCounts: counts,
}));

import { adminGatewayKeyRoutes } from '../../src/routes/admin/gatewayKeys.js';

async function build() {
  const app = Fastify();
  await app.register(adminGatewayKeyRoutes);
  await app.ready();
  return app;
}

beforeEach(() => { counts.mockReset(); });

describe('GET /v1/admin/ai/keys/health', () => {
  it('returns counts only', async () => {
    const value = { total: 5, active: 4, quarantined: 1, cooling: 1, leased: 1, free: 2 };
    counts.mockResolvedValue(value);
    const app = await build();
    const res = await app.inject({ method: 'GET', url: '/v1/admin/ai/keys/health' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({
      keys: value, replicaHealthWrites: { pending: 0, unconfirmed: 0, settling: 0 },
    });
    await app.close();
  });

  it('answers 503 without details when the read fails', async () => {
    counts.mockImplementation(async () => { throw new Error('mongo secret detail'); });
    const app = await build();
    const res = await app.inject({ method: 'GET', url: '/v1/admin/ai/keys/health' });
    expect(res.statusCode).toBe(503);
    expect(res.body).not.toContain('secret');
    await app.close();
  });
});
