import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { normalizeCostReview } from '../../src/gateway/costReviewShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const now = () => 10_000_000_000;
const arm = (cost, latencyMs = 100, failed = 0) => Array.from({ length: 30 }, (_, i) =>
  i < failed ? { fixture: i + 1, outcome: 'failed', attemptsMicros: [cost, cost] } :
    { fixture: i + 1, outcome: 'complete', latencyMs, attemptsMicros: [cost] });
const input = { observedAt: now(), pricingAsOf: now() - 60000, currency: 'USD', latencyTargetMs: 200,
  candidate: arm(800), incumbent: arm(1000) };
const evaluate = x => evaluateOpsShadow(normalizeCostReview(x, { now }), { now });

it('counts all charged attempts per successful logical request and respects cost, success and latency', () => {
  expect(evaluate(input).baseline).toBe('review_lower_cost_candidate');
  const failed = evaluate({ ...input, candidate: arm(800, 100, 2) });
  expect(failed.stats.candidateUnitCost).toBe(800 * 32 / 28);
  expect(failed.baseline).toBe('observe');
  expect(evaluate({ ...input, candidate: arm(800, 300) }).baseline).toBe('observe');
  expect(evaluate({ ...input, incumbent: arm(0) }).baseline).toBe('observe');
  expect(evaluate({ ...input, pricingAsOf: now() - 86400001 }).status).toBe('insufficient_evidence');
});

it('rejects mixed/non-normalized receipts and uncertain coverage', () => {
  const invalid = [...input.candidate];
  invalid[0] = { ...invalid[0], attemptsMicros: [0.1] };
  expect(normalizeCostReview({ ...input, candidate: invalid }, { now })).toBeNull();
  expect(normalizeCostReview({ ...input, candidate: input.candidate.slice(1) }, { now })).toBeNull();
  expect(normalizeCostReview({ ...input, currency: 'USD/INR' }, { now })).toBeNull();
  expect(evaluate({ ...input, candidate: arm(500, 100, 25) }).status).toBe('insufficient_evidence');
});

it('accepts only normalized owner-submitted cost evidence and sends just aggregates to review', async () => {
  const app = Fastify();
  const review = vi.fn(async snapshot => evaluateOpsShadow(snapshot, { now }));
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { costSnapshot: data => normalizeCostReview(data, { now }), review, shadowEnabled: false });
  const url = '/v1/models/gateway-routing/shadow/cost-review?compare=true';
  const post = (role, payload) => app.inject({ method: 'POST', url, headers: { role }, payload });
  try {
    const forbidden = await post('admin', input);
    expect(forbidden.statusCode).toBe(403);
    expect(review).not.toHaveBeenCalled();
    const valid = await post('owner', input);
    expect(valid.json()).toMatchObject({ id: 32, baseline: 'review_lower_cost_candidate', mode: 'shadow_only', currency: 'USD' });
    expect(JSON.stringify(review.mock.lastCall[0])).not.toMatch(/USD|fixture|attemptsMicros/);
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
    expect((await post('owner', { ...input, privateInvoice: 'not allowed' })).statusCode).toBe(400);
  } finally { await app.close(); }
});
