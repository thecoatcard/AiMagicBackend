import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { readReleaseCohortSnapshot, validateReleaseCohortQuery } from '../../src/gateway/releaseCohortShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const t = 1_700_000_000_000;
const now = () => t;
const ago = ms => new Date(t - ms).toISOString();
const query = { product: 'web', operation: 'web_generate', release_at: ago(25 * 60_000) };
const valid = () => validateReleaseCohortQuery(query, { now });
const counts = [{ _id: 'prior', count: 50, unresolved: 1 }, { _id: 'current', count: 48, unresolved: 8 }];
const rows = (matched = 100, grouped = counts) => [{ scan: [{ matched }], grouped }];

it('bounds known route windows, rejects invalid dates, and waits for completed post-release coverage', () => {
  expect(valid()).toMatchObject({ status: 'ready', observedAt: t, start: new Date(t - 40 * 60_000), end: new Date(t - 10 * 60_000) });
  for (const changes of [{ product: '__proto__' }, { operation: 'toString' }, { release_at: 'yesterday' },
    { release_at: '2026-02-31T00:00:00.000Z' }, { release_at: ago(-2000) }]) {
    expect(validateReleaseCohortQuery({ ...query, ...changes }, { now }).status).toBe('invalid');
  }
  for (const time of [ago(10 * 60_000), ago(48 * 60 * 60_000)]) {
    expect(validateReleaseCohortQuery({ ...query, release_at: time }, { now }).status).toBe('insufficient_evidence');
  }
});

it.each([
  [],
  rows(5001),
  rows(30),
  rows(96),
  rows(100, [counts[0], { ...counts[1], unresolved: 49 }]),
  rows(100, [counts[0], counts[0]]),
  rows(100, [counts[0], { ...counts[1], count: 29 }]),
])('abstains on oversized, partial, malformed or sparse observations %#', async grouped => {
  expect(await readReleaseCohortSnapshot(valid(), { aggregate: async () => grouped })).toBeNull();
});

it('routes release outcomes only to owners and does not treat missing data as a healthy release', async () => {
  const app = Fastify();
  const aggregate = vi.fn(async () => rows());
  const review = vi.fn(async input => evaluateOpsShadow(input, { now }));
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { shadowEnabled: true, review,
    validateRelease: input => validateReleaseCohortQuery(input, { now }),
    readReleaseCohort: scope => readReleaseCohortSnapshot(scope, { aggregate }),
  });
  const url = '/v1/models/gateway-routing/shadow/release-outcomes?' + new URLSearchParams(query);
  try {
    expect((await app.inject({ url, headers: { role: 'admin' } })).statusCode).toBe(403);
    expect(aggregate).not.toHaveBeenCalled();
    const result = await app.inject({ url, headers: { role: 'owner' } });
    expect(result.json()).toMatchObject({ id: 18, baseline: 'investigate_recent_release_cohort', mode: 'shadow_only',
      basis: 'recorded_final_usage_events_owner_supplied_release_time' });
    expect(review).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ samples: 48 }), { compare: false });
    aggregate.mockRejectedValueOnce(new Error('private query detail'));
    const failed = await app.inject({ url, headers: { role: 'owner' } });
    expect(failed.json().status).toBe('insufficient_evidence');
    expect(failed.body).not.toContain('private query detail');
  } finally { await app.close(); }
});
