import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { readBuildLatencySnapshot, validateBuildLatencyQuery } from '../../src/gateway/buildLatencyShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const now = () => 1700000000000;
const query = { version: '1.2.3', baseline_version: '1.2.2' };
const cohort = (period, version, latency, count = 30) => Array.from({ length: count }, () => ({ period, version, latency }));
const rows = [
  ...cohort('prior', '1.2.2', 500), ...cohort('current', '1.2.3', 1400),
  ...cohort('prior', 'other', 500, 650), ...cohort('current', 'other', 500, 650),
];
const pack = (records, matched = records.length) => [{ records, scan: [{ matched }] }];
const scope = () => validateBuildLatencyQuery(query, { now });

it('allows distinct package versions for measured Coatcard Live only', () => {
  expect(scope()).toMatchObject({ status: 'ready', product: 'coatcard', operation: 'coatcard_live',
    currentVersion: query.version, priorVersion: query.baseline_version });
  expect(validateBuildLatencyQuery({ ...query, version: 'not a build' }, { now }).status).toBe('invalid');
  expect(validateBuildLatencyQuery({ ...query, version: query.baseline_version }, { now }).status).toBe('invalid');
});

it.each([
  pack(rows, 5001), pack(rows, 12), pack(rows.filter(row => row.version !== '1.2.2')),
  pack([...cohort('prior', '1.2.2', null, 40), ...rows]),
  pack([{ period: 'unknown' }, ...rows]),
])('abstains rather than treating missing latency or version samples as zero %#', async value => {
  expect(await readBuildLatencySnapshot(scope(), { aggregate: async () => value })).toBeNull();
});

it('shows a version regression even when portfolio P95 is flat, in the owner report only', async () => {
  const app = Fastify();
  const aggregate = vi.fn(async () => pack(rows));
  const review = vi.fn(async data => evaluateOpsShadow(data, { now }));
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { shadowEnabled: true, review,
    validateBuild: input => validateBuildLatencyQuery(input, { now }),
    readBuildLatency: validated => readBuildLatencySnapshot(validated, { aggregate }),
  });
  const url = '/v1/models/gateway-routing/shadow/build-latency?' + new URLSearchParams(query);
  try {
    const denied = await app.inject({ url, headers: { role: 'admin' } });
    expect(denied.statusCode).toBe(403);
    expect(aggregate).not.toHaveBeenCalled();
    const result = await app.inject({ url, headers: { role: 'owner' } });
    expect(result.json()).toMatchObject({ id: 27, baseline: 'surface_cohort_regression', mode: 'shadow_only', samples: 30,
      stats: { cohortP95Ms: 1400, baselineCohortP95Ms: 500, portfolioP95Ms: 500, baselinePortfolioP95Ms: 500 } });
    expect(result.body).not.toContain('1.2.3');
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
    aggregate.mockRejectedValueOnce(new Error('fixture private query'));
    const failed = await app.inject({ url, headers: { role: 'owner' } });
    expect(failed.json().status).toBe('insufficient_evidence');
    expect(failed.body).not.toContain('fixture private query');
  } finally { await app.close(); }
});
