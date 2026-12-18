import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { canaryReviewSnapshot } from '../../src/gateway/canaryReviewShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const now = () => 10000000;
function cases(ms, empty = 0) {
  return Array.from({ length: 40 }, (_, i) => i < empty ? { fixture: i + 1, outcome: 'empty' } :
    { fixture: i + 1, outcome: 'complete', latencyMs: ms });
}
const input = { observedAt: now(), baseline: cases(1000), canary: cases(600, 7) };
it('uses identical successful pairs for latency and counts empty replies separately', () => {
  const biased = { ...input, baseline: input.baseline.map((r, i) => i < 7 ? { ...r, latencyMs: 500000 } : r) };
  const result = canaryReviewSnapshot(biased, { now });
  expect(result.stats).toEqual({ baselineMedianMs: 1000, canaryMedianMs: 600, baselineEmptyRate: 0, canaryEmptyRate: .175 });
  expect(evaluateOpsShadow(result, { now }).baseline).toBe('recommend_holding_canary');
  expect(evaluateOpsShadow(canaryReviewSnapshot({ ...input, canary: cases(500) }, { now }), { now }).baseline).toBe('observe');
});

it('rejects unrelated, duplicate, or non-normalized receipts', () => {
  expect(canaryReviewSnapshot({ ...input, canary: input.canary.slice(1) }, { now })).toBeNull();
  expect(canaryReviewSnapshot({ ...input, canary: [input.canary[1], ...input.canary.slice(1)] }, { now })).toBeNull();
  expect(canaryReviewSnapshot({ ...input, canary: [{ ...input.canary[0], toolArgs: 'never needed' }, ...input.canary.slice(1)] }, { now })).toBeNull();
  expect(canaryReviewSnapshot({ ...input, observedAt: now() + 1 }, { now })).toBeNull();
});

it('abstains if records are stale or outcome coverage is low', () => {
  expect(canaryReviewSnapshot({ ...input, observedAt: now() - 900001 }, { now }).samples).toBe(0);
  const c = { ...input, canary: input.canary.map(r => r.fixture < 14 ? { fixture: r.fixture, outcome: 'unknown' } : r) };
  expect(canaryReviewSnapshot(c, { now }).samples).toBe(0);
});

it('accepts only owner-submitted paired summaries and keeps rollout immutable', async () => {
  const app = Fastify();
  const review = vi.fn(async snapshot => evaluateOpsShadow(snapshot, { now }));
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { shadowEnabled: false, review, canarySnapshot: value => canaryReviewSnapshot(value, { now }) });
  const url = '/v1/models/gateway-routing/shadow/canary-review?compare=true';
  const send = (role, payload) => app.inject({ url, method: 'POST', headers: { role }, payload });
  try {
    const denied = await send('admin', input);
    expect(denied.statusCode).toBe(403);
    expect(review).not.toHaveBeenCalled();
    const result = await send('owner', input);
    expect(result.json()).toMatchObject({ id: 28, baseline: 'recommend_holding_canary', mode: 'shadow_only' });
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
    const invalid = await send('owner', { ...input, rawPrompt: 'foo' });
    expect(invalid.statusCode).toBe(400);
  } finally { await app.close(); }
});
