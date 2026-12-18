import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createBatchBacklogShadow } from '../../src/gateway/batchBacklogShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const state = { counts: { waiting: 40, active: 5 }, paused: false, fleetConcurrency: 5 };
function window(obs, { age = 300, capped = 0, responses = 30 } = {}) {
  for (let i = 0; i < 30; i++) {
    const slot = obs.started(age);
    if (i < responses) obs.firstProviderStatus(i < capped ? 429 : 200, slot);
  }
}

it('does not turn a missing, paused or empty queue into a recommendation', () => {
  let t = 2000;
  const obs = createBatchBacklogShadow({ now: () => t });
  window(obs);
  expect(obs.snapshot(state)).toBeNull();
  t += 300_000;
  window(obs, { age: 12000, capped: 7 });
  for (const override of [{ paused: true }, { paused: undefined }, { counts: { waiting: 0, active: 5 } },
    { counts: { waiting: -1, active: 5 } }, { counts: { waiting: 3 } }]) {
    expect(obs.snapshot({ ...state, ...override })).toBeNull();
  }
  expect(obs.snapshot(state)).toMatchObject({ id: 13, samples: 30, stats: { queueAgeMs: 16000, baselineQueueAgeMs: 500 } });
});

it('does not mistake a shared queue count for one worker\'s utilization', () => {
  let t = 2000;
  const obs = createBatchBacklogShadow({ now: () => t });
  window(obs);
  t += 300_000;
  window(obs, { age: 12000 });
  const counts = { waiting: 20, active: 8 };
  const uncertain = obs.snapshot({ counts, paused: false, concurrency: 5 });
  expect(uncertain.stats.workerUtilization).toBeNull();
  expect(evaluateOpsShadow(uncertain, { now: () => t }).baseline).toBe('observe');
  const known = obs.snapshot({ counts, paused: false, fleetConcurrency: 10 });
  expect(known.stats.workerUtilization).toBe(.8);
  expect(evaluateOpsShadow(known, { now: () => t }).baseline).toBe('observe');
});

it('rejects missing provider coverage and receipts arriving outside their first-start window', () => {
  let t = 2000;
  const obs = createBatchBacklogShadow({ now: () => t });
  window(obs);
  const prior = obs.started(220);
  t += 300_000;
  for (let i = 0; i < 100; i++) obs.firstProviderStatus(429, prior);
  window(obs, { age: 17000, capped: 6, responses: 21 });
  expect(obs.snapshot(state)).toBeNull();
});

it.each([[7, 5, 'review_backpressure'], [0, 5, 'consider_bounded_concurrency_trial'], [0, 2, 'observe']])(
  'only gives a queue-management recommendation in shadow mode: %s %s %s', async (capped, active, expected) => {
    let t = 2000;
    const obs = createBatchBacklogShadow({ now: () => t });
    window(obs);
    t += 300_000;
    window(obs, { age: 12000, capped });
    const review = vi.fn(async snapshot => evaluateOpsShadow(snapshot, { now: () => t }));
    const readBatchQueue = vi.fn(async () => ({ ...state, counts: { waiting: 25, active } }));
    const app = Fastify();
    app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
    app.register(modelRecommendationRoutes, { batchShadow: obs, shadowEnabled: true, readBatchQueue, review });
    const url = '/v1/models/gateway-routing/shadow/batch-backlog';
    try {
      expect((await app.inject({ url, headers: { role: 'admin' } })).statusCode).toBe(403);
      expect(readBatchQueue).not.toHaveBeenCalled();
      const report = await app.inject({ url, headers: { role: 'owner' } });
      expect(report.json()).toMatchObject({ id: 13, baseline: expected, mode: 'shadow_only',
        basis: 'batch_first_start_wait_and_primary_provider_status' });
      expect(review.mock.lastCall[1]).toEqual({ compare: false });
      readBatchQueue.mockRejectedValueOnce(new Error('private store failure'));
      const failed = await app.inject({ url, headers: { role: 'owner' } });
      expect(failed.json()).toMatchObject({ status: 'insufficient_evidence' });
      expect(failed.body).not.toContain('private store failure');
    } finally { await app.close(); }
  });
