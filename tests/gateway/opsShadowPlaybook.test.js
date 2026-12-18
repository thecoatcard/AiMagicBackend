import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { compareOpsShadow, coverageShadowSnapshot, evaluateOpsShadow, listOpsShadowCases } from '../../src/gateway/opsShadowPlaybook.js';
import { createOpsShadowReview } from '../../src/gateway/opsShadowReview.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const cases = new Map(listOpsShadowCases().map(row => [row.id, row]));
const clock = 100_000_000;
const now = () => clock;
const samples = [
  [6, [.12, .01], 'prefer_validated_json_candidate'],
  [7, [.16, .02, .03], 'trial_large_document_candidate'],
  [8, [true, .99, .98, 1200, 1100], 'review_model_restoration'],
  [9, [.99, .98, 1200, 1100], 'consider_shadow_trial'],
  [10, [700, 700, 200, 900, 900], 'investigate_lease_contention'],
  [11, [.2, .02, .01, .01], 'review_provider_quota'],
  [12, [.3, .1, true], 'review_fallback_capacity'],
  [13, [14000, 4500, .18, .01, .95], 'review_backpressure'],
  [14, [240000, 10000, 40], 'review_age_based_priority'],
  [15, [.1, .7, .3], 'review_retry_budget'],
  [16, [300, 20, 450, 100], 'investigate_storage_bottleneck'],
  [17, [100, .98], 'inspect_validation_cluster'],
  [18, [.2, .01, true], 'investigate_recent_release_cohort'],
  [19, [900, 600, 200, 500, 12000, 500], 'flag_delayed_reporting'],
  [20, [.99, .15, .02], 'investigate_live_upstream'],
  [21, [.35, .02], 'review_long_session_limits'],
  [22, [.99, .35, .02], 'investigate_client_playback'],
  [23, [2, 0, 4], 'investigate_shared_connector'],
  [24, [.4, .4, .4, .9], 'test_post_connect_status'],
  [25, [8, 3, true], 'group_as_suspected_incident'],
  [26, [8000, .01, .03], 'raise_review_priority'],
  [27, [3000, 900, 1250, 1200], 'surface_cohort_regression'],
  [28, [1000, 700, .01, .08], 'recommend_holding_canary'],
  [29, [200, 100, 55], 'prioritize_stream_tests'],
  [30, [.4, .01, .01], 'investigate_redis_dependency'],
  [31, [5, 4000, 1000, .9], 'review_peak_capacity'],
  [32, [.0005, .001, .97, .97, 900, 1000], 'review_lower_cost_candidate'],
  [33, [3000, 1500, 1230, 1250], 'inspect_retrieval_efficiency'],
  [34, [.17, .01, .2], 'inspect_quota_scope_and_estimates'],
  [35, [.22, .001], 'flag_incomplete_coverage'],
  [36, [45, 10, .23, .01], 'review_voice_setup_flow'],
];
function snapshot(id, values = samples.find(tuple => tuple[0] === id)?.[1]) {
  const keys = Object.keys(cases.get(id).fields);
  return { id, samples: 150, observedAt: clock, stats: Object.fromEntries(keys.map((key, i) => [key, values[i]])) };
}

it.each(samples)('%i gives a bounded recommendation and refuses stale or incomplete evidence', (id, values, baseline) => {
  const input = snapshot(id, values);
  expect(evaluateOpsShadow(input, { now })).toMatchObject({ status: 'evaluated', baseline, options: ['observe', baseline] });
  expect(evaluateOpsShadow({ ...input, observedAt: clock - 900_001 }, { now }).status).toBe('insufficient_evidence');
  expect(evaluateOpsShadow({ ...input, samples: id === 25 ? 2 : 29 }, { now }).status).toBe('insufficient_evidence');
  const [missing, ...remaining] = Object.entries(input.stats);
  expect(evaluateOpsShadow({ ...input, stats: Object.fromEntries(remaining) }, { now }).status).toBe('insufficient_evidence');
  expect(evaluateOpsShadow({ ...input, stats: { ...input.stats, [missing[0]]: '10' } }, { now }).status).toBe('insufficient_evidence');
});

it('builds case 35 from independent recorded outcome counts without fabricating missing totals', () => {
  const input = coverageShadowSnapshot({ total_requests: 1000, unresolved: 175, failed: 3 }, clock);
  expect(evaluateOpsShadow(input, { now }).baseline).toBe('flag_incomplete_coverage');
  expect(coverageShadowSnapshot({ total_requests: 100, unresolved: 101, failed: 0 }, clock)).toBeNull();
  expect(coverageShadowSnapshot({ total_requests: 100, failed: 0 }, clock)).toBeNull();
});

it('constrains provider recommendations and keeps the deterministic baseline on errors', async () => {
  const input = snapshot(6);
  const decide = vi.fn(async () => ({ type: 'choice', choice: 'observe', confidence: .9 }));
  expect(await compareOpsShadow(input, { now, decide })).toMatchObject({ baseline: 'prefer_validated_json_candidate', decision: 'observe' });
  expect(JSON.parse(decide.mock.calls[0][0].input)).toEqual({ caseId: 6, samples: 150, stats: input.stats });
  decide.mockResolvedValueOnce({ type: 'choice', choice: 'deploy', confidence: 1 });
  expect(await compareOpsShadow(input, { now, decide })).not.toHaveProperty('decision');
  decide.mockRejectedValueOnce(new Error('offline'));
  expect(await compareOpsShadow(input, { now, decide })).not.toHaveProperty('decision');
  expect(await compareOpsShadow({ ...input, stats: { ...input.stats, credentials: 'never pass' } }, { now, decide })).toEqual({ id: 6, status: 'invalid_input' });
  expect(decide).toHaveBeenCalledTimes(3);
});

it('does not call the provider by default and throttles optional comparisons', async () => {
  const request = vi.fn(async () => ({ status: 200, data: { answers: { recommendation: { type: 'choice', choice: 'observe', confidence: .9 } } } }));
  const evaluate = createOpsShadowReview({ now, request });
  const input = snapshot(13);
  await expect(evaluate(input)).resolves.not.toHaveProperty('decision');
  expect(request).not.toHaveBeenCalled();
  await expect(evaluate(input, { compare: true })).resolves.toMatchObject({ decision: 'observe' });
  await expect(evaluate(input, { compare: true })).resolves.not.toHaveProperty('decision');
  expect(request).toHaveBeenCalledTimes(1);
});

it('exposes the scenario list and comparison only to owners and refuses provider opt-in if disabled', async () => {
  const app = Fastify();
  app.addHook('onRequest', async request => { request.user = { role: request.headers.role }; });
  const review = vi.fn(async data => evaluateOpsShadow(data, { now }));
  app.register(modelRecommendationRoutes, { review, shadowEnabled: false });
  const root = '/v1/models/gateway-routing/shadow';
  try {
    const list = await app.inject({ url: root + '/cases', headers: { role: 'owner' } });
    expect(list.json().cases.map(({ id }) => id)).toEqual(samples.map(([id]) => id));
    const req = { url: root + '/evaluate?compare=true', method: 'POST', payload: snapshot(6) };
    expect((await app.inject({ ...req, headers: { role: 'admin' } })).statusCode).toBe(403);
    expect(review).not.toHaveBeenCalled();
    const reply = await app.inject({ ...req, headers: { role: 'owner' } });
    expect(reply.json()).toMatchObject({ mode: 'shadow_only', baseline: 'prefer_validated_json_candidate' });
    expect(review).toHaveBeenCalledExactlyOnceWith(snapshot(6), { compare: false });
    expect((await app.inject({ ...req, headers: { role: 'owner' }, payload: { ...snapshot(6), extra: 'sensitive' } })).statusCode).toBe(400);
  } finally { await app.close(); }
});
