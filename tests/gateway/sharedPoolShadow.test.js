import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createSharedPoolShadow } from '../../src/gateway/sharedPoolShadow.js';
import { createSharedProviderPool } from '../../src/gateway/sharedProviderPool.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const start = 8000, windowMs = 300_000;
const wanted = 'we-picked-a-credential';
const available = { credentialId: 'fixture-alternate' };

function feed(shadow, { slow = false, misses = false, errors = 0, dispatchMs = 100, flowOnly = false } = {}) {
  for (let i = 0; i < 30; i++) {
    for (const product of flowOnly ? ['flow'] : ['flow', 'web']) {
      shadow.lease(product, { elapsedMs: slow ? 180 : 20, attemptedPreferred: true, missedPreferred: misses && i < 9 });
      shadow.dispatch(product, dispatchMs);
    }
  }
  for (let i = 0; i < errors; i++) shadow.lease('flow', { elapsedMs: 100, databaseError: true });
}

it('needs comparable windows, corroborating misses on both products, and a healthy store', () => {
  let t = start;
  const shadow = createSharedPoolShadow({ now: () => t });
  feed(shadow);
  expect(shadow.snapshot()).toBeNull();
  t += windowMs;
  feed(shadow, { slow: true, flowOnly: true });
  expect(shadow.snapshot()).toBeNull();
  feed(shadow, { slow: true });
  expect(shadow.snapshot()).toMatchObject({ evidence: false, reason: 'no_shared_miss_increase' });
  t += 2 * windowMs;
  expect(shadow.snapshot()).toBeNull();
});

it('does not blame lease pressure when the provider slowed or credential-store reads failed', () => {
  let t = start;
  const shadow = createSharedPoolShadow({ now: () => t });
  feed(shadow);
  t += windowMs;
  feed(shadow, { slow: true, misses: true, dispatchMs: 700 });
  const slower = shadow.snapshot();
  expect(slower.evidence).toBe(true);
  expect(evaluateOpsShadow(slower.snapshot, { now: () => t }).baseline).toBe('observe');
  feed(shadow, { slow: true, misses: true, errors: 10 });
  expect(shadow.snapshot()).toMatchObject({ evidence: false, reason: 'credential_store_errors' });
});

it('preserves preferred, fallback, no-result and thrown store outcomes; explicitly excluded picks never count as contention', async () => {
  const acquireCredential = vi.fn();
  const observe = vi.fn();
  const pool = createSharedProviderPool({ acquireCredential, poolMode: () => 'enforce',
    collect: () => true, clock: () => 10, shadow: { lease: observe } });
  const input = { product: 'flow', ttlMs: 20, credentialId: wanted };
  acquireCredential.mockResolvedValueOnce(available);
  await expect(pool.acquire(input)).resolves.toBe(available);
  expect(observe.mock.lastCall[1]).toMatchObject({ attemptedPreferred: true, missedPreferred: false });
  acquireCredential.mockResolvedValueOnce(null).mockResolvedValueOnce(available);
  await expect(pool.acquire(input)).resolves.toBe(available);
  expect(observe.mock.lastCall[1]).toMatchObject({ attemptedPreferred: true, missedPreferred: true });
  expect(acquireCredential.mock.lastCall[0]).toEqual({ product: 'shared', ttlMs: 20, excludeIds: [wanted] });
  acquireCredential.mockResolvedValueOnce(null);
  await expect(pool.acquire({ ...input, excludeIds: [wanted] })).resolves.toBeNull();
  expect(observe.mock.lastCall[1]).toMatchObject({ attemptedPreferred: false, missedPreferred: false });
  acquireCredential.mockRejectedValueOnce(new Error('store offline'));
  await expect(pool.acquire(input)).rejects.toThrow('store offline');
  expect(observe.mock.lastCall[1]).toMatchObject({ databaseError: true });
  observe.mockImplementationOnce(() => { throw new Error('telemetry unavailable'); });
  acquireCredential.mockResolvedValueOnce(available);
  await expect(pool.acquire(input)).resolves.toBe(available);
});

it('keeps product-isolated and shadow-disabled inventories out of the pressure report', async () => {
  const observe = vi.fn(), acquireCredential = vi.fn(async () => available);
  for (const [mode, enabled] of [['off', true], ['shadow', true], ['enforce', false]]) {
    const pool = createSharedProviderPool({ acquireCredential, poolMode: () => mode, collect: () => enabled, shadow: { lease: observe } });
    await expect(pool.acquire({ product: 'web', ttlMs: 20, credentialId: wanted })).resolves.toBe(available);
  }
  expect(observe).not.toHaveBeenCalled();
});

it('evaluates real shared-acquire observations through the owner-only HTTP route without changing leases', async () => {
  let t = start, perf = 0, pressure = false, miss = false;
  const shadow = createSharedPoolShadow({ now: () => t });
  const acquireCredential = vi.fn(async args => {
    expect(args.product).toBe('shared');
    perf += pressure ? 100 : 20;
    if (args.credentialId && miss) return null;
    return available;
  });
  const pool = createSharedProviderPool({ acquireCredential, poolMode: () => 'enforce', collect: () => true,
    clock: () => perf, shadow });
  const review = vi.fn(async input => evaluateOpsShadow(input, { now: () => t }));
  const app = Fastify();
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { poolShadow: shadow, shadowEnabled: true, review });
  const url = '/v1/models/gateway-routing/shadow/pool-pressure';
  async function loadWindow() {
    for (let i = 0; i < 30; i++) {
      for (const product of ['flow', 'web']) {
        miss = pressure && i < 9;
        expect(await pool.acquire({ product, ttlMs: 20, credentialId: wanted })).toBe(available);
        shadow.dispatch(product, 120);
      }
    }
  }
  try {
    expect((await app.inject({ url, headers: { role: 'admin' } })).statusCode).toBe(403);
    await loadWindow();
    expect((await app.inject({ url, headers: { role: 'owner' } })).json().status).toBe('insufficient_evidence');
    expect(review).not.toHaveBeenCalled();
    t += windowMs;
    pressure = true;
    await loadWindow();
    const result = await app.inject({ url, headers: { role: 'owner' } });
    expect(result.json()).toMatchObject({ id: 10, mode: 'shadow_only', baseline: 'investigate_lease_contention' });
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
    expect(result.body).not.toContain(wanted);
    expect(result.body).not.toContain(available.credentialId);
  } finally { await app.close(); }
});
