import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { quotaUxReviewSnapshot } from '../../src/gateway/quotaUxReviewShadow.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';

const now = () => 1700000000000;
const mode = 'typed_shared_hourly';
const frame = { mode, durationMs: 3600000, attempts: 100, quotaDenials: 2, used: 2000, limit: 10000 };
const input = { observedAt: now(), mode, product: 'flow', operation: 'flow_cleanup',
  baseline: frame, current: { ...frame, quotaDenials: 20 } };
const evaluate = x => evaluateOpsShadow(quotaUxReviewSnapshot(x, { now }), { now });

it('compares elevated denial rates only with low measured utilization', () => {
  expect(evaluate(input)).toMatchObject({ baseline: 'inspect_quota_scope_and_estimates', stats: { denialRate: .2, overallUtilization: .2 } });
  expect(evaluate({ ...input, current: { ...input.current, used: 8000 } }).baseline).toBe('observe');
  expect(evaluate({ ...input, current: frame }).baseline).toBe('observe');
  expect(evaluate({ ...input, current: { ...input.current, attempts: 25 } }).status).toBe('insufficient_evidence');
  expect(evaluate({ ...input, observedAt: now() - 900001 }).status).toBe('insufficient_evidence');
});

it.each([
  { mode: 'legacy_rate_limit' }, { durationMs: 60000 }, { quotaDenials: 101 }, { used: 10001 },
  { accountId: 'private' }, { used: -1 }, { limit: 0 },
])('rejects mismatched or non-aggregate counters %#', changes => {
  expect(quotaUxReviewSnapshot({ ...input, current: { ...input.current, ...changes } }, { now })).toBeNull();
});

it('produces only an owner advisory, without applying a quota change', async () => {
  const app = Fastify();
  const review = vi.fn(async snapshot => evaluateOpsShadow(snapshot, { now }));
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { quotaSnapshot: body => quotaUxReviewSnapshot(body, { now }), review, shadowEnabled: false });
  const url = '/v1/models/gateway-routing/shadow/quota-ux-review?compare=true';
  const send = (role, payload) => app.inject({ method: 'POST', url, headers: { role }, payload });
  try {
    const denied = await send('admin', input);
    expect(denied.statusCode).toBe(403);
    const result = await send('owner', input);
    expect(result.json()).toMatchObject({ id: 34, mode: 'shadow_only', baseline: 'inspect_quota_scope_and_estimates' });
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
    expect((await send('owner', { ...input, operation: 'web_generate' })).statusCode).toBe(400);
    expect(review).toHaveBeenCalledTimes(1);
  } finally { await app.close(); }
});
