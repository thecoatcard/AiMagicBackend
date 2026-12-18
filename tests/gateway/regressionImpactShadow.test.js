import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { readRegressionImpactSnapshot, validateRegressionImpactQuery } from '../../src/gateway/releaseCohortShadow.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';

const now = () => 1_700_000_000_000;
const route = { product: 'web', operation: 'web_generate' };
const scope = () => validateRegressionImpactQuery(route, { now });
const cohort = (_id, count, failed, cancelled = 0, unresolved = 0) => ({ _id, count, failed, cancelled, unresolved });
const pack = (prior, current, matched = prior.count + current.count) => [{ scan: [{ matched }], grouped: [prior, current] }];

it('compares two settled adjacent windows confined to an approved product operation', () => {
  expect(scope()).toMatchObject({ status: 'ready', ...route, start: new Date(now() - 35 * 60000),
    released: new Date(now() - 20 * 60000), end: new Date(now() - 5 * 60000) });
  expect(validateRegressionImpactQuery({ product: 'web', operation: '__proto__' }, { now }).status).toBe('invalid');
});

it.each([
  pack(cohort('prior', 50, 1), cohort('current', 50, 1, 10, 10)),
  pack(cohort('prior', 50, 51), cohort('current', 50, 1)),
  pack(cohort('prior', 50, 1), cohort('current', 50, null)),
  pack(cohort('prior', 40, 0), cohort('current', 39, 0), 20001),
])('abstains on missing coverage, inconsistent counts or truncation %#', async data => {
  expect(await readRegressionImpactSnapshot(scope(), { aggregate: async () => data })).toBeNull();
});

it.each([[100, 3, 2, 'observe'], [8000, 240, 160, 'raise_review_priority']])(
  'owner report separates low- and high-volume cohorts with the same percentage change', async (size, failed, expected, baseline) => {
    const aggregate = vi.fn(async () => pack(cohort('prior', size, size / 100), cohort('current', size + 5, failed, 2, 3)));
    const review = vi.fn(async data => evaluateOpsShadow(data, { now }));
    const app = Fastify();
    app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
    app.register(modelRecommendationRoutes, { shadowEnabled: true, review,
      validateImpact: q => validateRegressionImpactQuery(q, { now }),
      readRegressionImpact: validated => readRegressionImpactSnapshot(validated, { aggregate }),
    });
    const url = '/v1/models/gateway-routing/shadow/regression-impact?' + new URLSearchParams(route);
    try {
      const denied = await app.inject({ url, headers: { role: 'admin' } });
      expect(denied.statusCode).toBe(403);
      expect(aggregate).not.toHaveBeenCalled();
      const result = await app.inject({ url, headers: { role: 'owner' } });
      expect(result.json()).toMatchObject({ id: 26, mode: 'shadow_only', estimatedExcessFailures: expected, baseline });
      expect(result.json().stats.affectedRequests).toBe(size);
      expect(aggregate).toHaveBeenCalledExactlyOnceWith(scope(), 20000);
      expect(review.mock.lastCall[1]).toEqual({ compare: false });
      aggregate.mockRejectedValueOnce(new Error('private query detail'));
      const unknown = await app.inject({ url, headers: { role: 'owner' } });
      expect(unknown.json().status).toBe('insufficient_evidence');
      expect(unknown.body).not.toContain('private query detail');
    } finally { await app.close(); }
  });
