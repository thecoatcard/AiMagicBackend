import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createPersistPressureShadow } from '../../src/gateway/persistPressureShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const window = 900_000;
it('does not compare stale, sparse, failed, or unknown observations', () => {
  let t = 1000;
  const obs = createPersistPressureShadow({ now: () => t });
  function fill(pending, elapsed) {
    obs.pending(pending);
    t += 90_000;
    obs.pending(pending);
    for (let i = 0; i < 30; i++) obs.write(elapsed, true);
  }
  fill(8, 25);
  expect(obs.snapshot()).toBeNull();
  t = window + 1000;
  obs.pending(20);
  for (let i = 0; i < 30; i++) obs.write(160, true);
  obs.pending(21);
  expect(obs.snapshot()).toBeNull(); // simultaneous reads cannot manufacture a second probe
  t += 90_000;
  obs.pending(45);
  expect(obs.snapshot()).toMatchObject({ id: 16, stats: { pending: 45, baselinePending: 8, storageP95Ms: 250, baselineStorageP95Ms: 25 } });
  t += 421_000;
  expect(obs.snapshot()).toBeNull();
  obs.pending(45);
  obs.write(10, false);
  obs.write(10, false);
  expect(obs.snapshot()).toBeNull(); // store errors are not successful latency samples
  obs.pending(null);
  expect(obs.snapshot()).toBeNull();
});

it('surfaces comparable pending and storage evidence only in the owner shadow report', async () => {
  let t = 1000;
  const obs = createPersistPressureShadow({ now: () => t });
  for (const [offset, pending, duration] of [[0, 8, 25], [window, 80, 250]]) {
    t = offset + 1000;
    obs.pending(pending);
    t += 90_000;
    obs.pending(pending);
    for (let i = 0; i < 31; i++) obs.write(duration, true);
  }
  const app = Fastify();
  const review = vi.fn(async data => evaluateOpsShadow(data, { now: () => t }));
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { shadowEnabled: true, persistPressure: obs, review });
  const url = '/v1/models/gateway-routing/shadow/persist-pressure';
  try {
    expect((await app.inject({ url, headers: { role: 'admin' } })).statusCode).toBe(403);
    expect(review).not.toHaveBeenCalled();
    const result = await app.inject({ url, headers: { role: 'owner' } });
    expect(result.json()).toMatchObject({ id: 16, mode: 'shadow_only', baseline: 'investigate_storage_bottleneck',
      basis: 'redis_pending_and_mongo_write_latency' });
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
    obs.pending(undefined);
    expect((await app.inject({ url, headers: { role: 'owner' } })).json().status).toBe('insufficient_evidence');
  } finally { await app.close(); }
});
