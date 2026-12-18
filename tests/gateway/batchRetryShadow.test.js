import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { classifyBatchRetryOutcome, createBatchRetryShadow } from '../../src/gateway/batchRetryShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const h = 300_000;
function feed(shadow, success, unknown = 0) {
  for (let i = 0; i < 40; i++) {
    shadow.observe({ attemptsMade: 0, allowedAttempts: 2, outcome: 'succeeded' });
    shadow.observe({ attemptsMade: 1, allowedAttempts: 2,
      outcome: i < success ? 'succeeded' : i < success + unknown ? 'unknown' : 'failed' });
  }
}

it('separates recognized worker results from unknown throws and malformed responses', () => {
  expect(classifyBatchRetryOutcome({ request_id: 'fixture', text: '' })).toBe('succeeded');
  expect(classifyBatchRetryOutcome({ request_id: 'fixture', text: 'test', error: 'confirmation failed' })).toBe('failed');
  expect(classifyBatchRetryOutcome({ error: 42 })).toBe('unknown');
  expect(classifyBatchRetryOutcome({ request_id: 'fixture' })).toBe('unknown');
  expect(classifyBatchRetryOutcome(null)).toBe('unknown');
});

it('does not mistake first jobs, intermediate retries, impossible or unverified outcomes for a useful final retry', () => {
  let clock = 1000;
  const shadow = createBatchRetryShadow({ now: () => clock });
  feed(shadow, 35);
  expect(shadow.snapshot()).toBeNull();
  clock += h;
  for (let i = 0; i < 50; i++) {
    shadow.observe({ attemptsMade: 0, allowedAttempts: 1, outcome: 'succeeded' });
    shadow.observe({ attemptsMade: 1, allowedAttempts: 3, outcome: 'succeeded' });
    shadow.observe({ attemptsMade: 2, allowedAttempts: 2, outcome: 'succeeded' });
  }
  expect(shadow.snapshot()).toBeNull();
  feed(shadow, 12, 8);
  expect(shadow.snapshot()).toBeNull(); // Too many unknown final results.
  clock += 2 * h;
  expect(shadow.snapshot()).toBeNull();
});

it('diagnoses only compared known final retries and leaves the worker policy alone', async () => {
  let clock = 1000;
  const shadow = createBatchRetryShadow({ now: () => clock });
  const review = vi.fn(async snapshot => evaluateOpsShadow(snapshot, { now: () => clock }));
  const app = Fastify();
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { retryShadow: shadow, review, shadowEnabled: true });
  const url = '/v1/models/gateway-routing/shadow/batch-retries';
  try {
    expect((await app.inject({ url, headers: { role: 'admin' } })).statusCode).toBe(403);
    expect((await app.inject({ url, headers: { role: 'owner' } })).json().status).toBe('insufficient_evidence');
    expect(review).not.toHaveBeenCalled();
    feed(shadow, 32);
    clock += h;
    feed(shadow, 12);
    const response = await app.inject({ url, headers: { role: 'owner' } });
    expect(response.json()).toMatchObject({ id: 15, baseline: 'review_retry_budget', mode: 'shadow_only',
      basis: 'final_bullmq_retry_known_worker_outcomes' });
    expect(review).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ samples: 40 }), { compare: false });
    clock += h;
    feed(shadow, 20);
    expect((await app.inject({ url, headers: { role: 'owner' } })).json().baseline).toBe('observe');
  } finally { await app.close(); }
});
