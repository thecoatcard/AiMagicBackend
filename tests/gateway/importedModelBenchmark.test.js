import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { benchmarkToSnapshot, checkBenchmarkModels, runSyntheticModelBenchmark } from '../../src/gateway/importedModelBenchmark.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const candidate = 'gemini-fixture-new';
const incumbent = 'gemini-fixture-current';
const route = { product: 'web', operation: 'web_generate', kind: 'generate', default_model: incumbent, selected_model: null };
const catalogue = { routes: [route], imported: [{ id: candidate, kinds: ['generate'] }, { id: 'gemini-fixture-embed', kinds: ['embed'] }] };
const identity = { product: route.product, operation: route.operation, candidate };
const now = () => 50_000;

function answer(prompt) {
  const numbers = Array.from(prompt.matchAll(/\b\d+\b/g), match => Number(match[0]));
  if (prompt.includes('sum of')) return numbers[0] + numbers[1];
  if (prompt.includes('larger integer')) return Math.max(...numbers);
  return prompt.match(/"([ab]+)"/)[1].length;
}

it('permits imported compatible text models only and respects the current owner assignment', () => {
  expect(checkBenchmarkModels(catalogue, identity)).toMatchObject({ candidate, incumbent });
  expect(checkBenchmarkModels(catalogue, { ...identity, candidate: incumbent })).toBeNull();
  expect(checkBenchmarkModels(catalogue, { ...identity, candidate: 'gemini-fixture-embed' })).toBeNull();
  expect(checkBenchmarkModels(catalogue, { ...identity, operation: 'unknown' })).toBeNull();
  expect(checkBenchmarkModels({ ...catalogue, routes: [{ ...route, selected_model: candidate }] }, identity)).toBeNull();
  expect(checkBenchmarkModels({ ...catalogue, routes: [{ ...route, selected_model: 'gemini-other' }] }, identity).incumbent).toBe('gemini-other');
});

it('runs both models on exactly the same 30 synthetic inputs with alternating order and rejects invalid reports', async () => {
  const dispatch = vi.fn(async ({ model, input }) => ({
    status: 'SUCCEEDED', value: JSON.stringify({ value: answer(input.text) + Number(model === incumbent && input.text.includes('larger integer')) }),
  }));
  const report = await runSyntheticModelBenchmark({ candidate, incumbent }, { dispatch, now });
  expect(dispatch).toHaveBeenCalledTimes(60);
  for (let i = 0; i < 60; i += 2) {
    const pair = dispatch.mock.calls.slice(i, i + 2).map(([args]) => args);
    expect(pair.map(p => p.model)).toEqual(i % 4 === 0 ? [candidate, incumbent] : [incumbent, candidate]);
    expect(pair[0].input).toEqual(pair[1].input);
  }
  const baseline = benchmarkToSnapshot(report, { candidate, incumbent });
  expect(baseline.stats.syntheticSuccessRate).toBe(1);
  expect(baseline.stats.incumbentSuccessRate).toBeCloseTo(2 / 3);
  expect(benchmarkToSnapshot({ ...report, candidate: [report.candidate[1], ...report.candidate.slice(1)] }, { candidate, incumbent })).toBeNull();
  expect(benchmarkToSnapshot({ ...report, incumbent: report.incumbent.slice(1) }, { candidate, incumbent })).toBeNull();
  expect(benchmarkToSnapshot(report, { candidate, incumbent: 'gemini-not-current' })).toBeNull();
  expect(JSON.stringify(report)).not.toContain('Return one JSON object');
});

it('records failures, truncated outputs and wrong JSON shape without storing text', async () => {
  const outputs = [{ status: 'FAILED', value: 'private' }, { status: 'SUCCEEDED', value: '{"value":0}', finishReason: 'MAX_TOKENS' },
    { status: 'SUCCEEDED', value: '[]' }, { status: 'SUCCEEDED', value: '{"private": true}' }, { status: 'SUCCEEDED', value: '{invalid' }];
  const dispatch = vi.fn(async () => { throw new Error('private failure'); });
  for (const output of outputs) dispatch.mockResolvedValueOnce(output);
  const report = await runSyntheticModelBenchmark({ candidate, incumbent }, { dispatch, now });
  expect(report.incumbent.every(r => !r.passed)).toBe(true);
  expect(report.candidate.every(r => !r.passed)).toBe(true);
  expect(evaluateOpsShadow(benchmarkToSnapshot(report, { candidate, incumbent }), { now }).status).toBe('insufficient_evidence');
  expect(JSON.stringify(report)).not.toContain('private');
});

it('stops the entire benchmark instead of overlapping unresponsive probe calls', async () => {
  const dispatch = vi.fn(() => new Promise(() => {}));
  const keepAlive = setTimeout(() => {}, 100);
  try {
    const report = await runSyntheticModelBenchmark({ candidate, incumbent }, { dispatch, now, timeoutMs: 10 });
    expect(report.stopped).toBe('probe_timeout');
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(benchmarkToSnapshot(report, { candidate, incumbent })).toBeNull();
  } finally { clearTimeout(keepAlive); }
});

it('accepts a matched owner benchmark report without changing or dispatching a model from the route', async () => {
  const app = Fastify();
  const read = vi.fn(async () => catalogue);
  const review = vi.fn(async snapshot => evaluateOpsShadow(snapshot, { now }));
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role, impersonated: req.headers.impersonated === 'yes' }; });
  app.register(modelRecommendationRoutes, { routing: { getRouting: read }, shadowEnabled: false, review });
  const report = await runSyntheticModelBenchmark({ candidate, incumbent }, { now, dispatch: async ({ input }) => ({
    status: 'SUCCEEDED', value: JSON.stringify({ value: answer(input.text) }),
  }) });
  const url = '/v1/models/gateway-routing/shadow/benchmark-report?compare=true';
  const post = (role, payload, extra = {}) => app.inject({ method: 'POST', url, headers: { role, ...extra }, payload });
  const payload = { ...identity, report };
  try {
    expect((await post('admin', payload)).statusCode).toBe(403);
    expect((await post('owner', payload, { impersonated: 'yes' })).statusCode).toBe(403);
    expect(read).not.toHaveBeenCalled();
    const result = await post('owner', payload);
    expect(result.json()).toMatchObject({ mode: 'shadow_only', id: 9, status: 'evaluated', candidate, incumbent });
    expect(review).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 9, samples: 30 }), { compare: false });
    expect((await post('owner', { ...payload, report: { ...report, models: { candidate, incumbent: 'gemini-outdated' } } })).statusCode).toBe(400);
    expect((await post('owner', { ...payload, extra: 'invalid' })).statusCode).toBe(400);
    read.mockRejectedValueOnce(new Error('private details'));
    const failed = await post('owner', payload);
    expect(failed.statusCode).toBe(503);
    expect(failed.body).not.toContain('private details');
  } finally { await app.close(); }
});
