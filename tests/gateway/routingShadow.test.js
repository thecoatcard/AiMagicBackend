import { expect, it, vi } from 'vitest';
import { createRoutingShadow } from '../../src/gateway/routingShadow.js';
import { classifyShadowProviderOutcome, createRoutingShadowStats, shadowRoutingBaseline, shadowRetryReason } from '../../src/gateway/routingShadowStats.js';

const flow = { product: 'flow', operation: 'flow_cleanup', kind: 'generate' };
const voice = { product: 'coatcard', operation: 'coatcard_chat', kind: 'stream' };
const models = ['gemini-fast', 'gemini-reliable'];

function record(stats, route, model, count, opts = {}) {
  for (let i = 0; i < count; i++) stats.observe(route, { model, shape: 0, attemptKind: 'primary',
    outcome: 'ok', elapsedMs: 900, ...opts });
}

it('01/03: compares only like operations and abstains for insufficient or expired samples', () => {
  let clock = 1000;
  const stats = createRoutingShadowStats({ now: () => clock });
  record(stats, flow, models[0], 25);
  record(stats, flow, models[0], 5, { outcome: 'empty' });
  record(stats, flow, models[1], 30);
  expect(shadowRoutingBaseline(flow, stats.snapshot(flow, models, 'primary', 0))).toEqual(models.toReversed());
  expect(shadowRoutingBaseline(flow, stats.snapshot({ ...flow, operation: 'flow_command' }, models, 'primary', 0))).toBeNull();
  expect(shadowRoutingBaseline(flow, stats.snapshot(flow, models, 'primary', 2))).toBeNull();
  clock += 15 * 60_000;
  expect(shadowRoutingBaseline(flow, stats.snapshot(flow, models, 'primary', 0))).toBeNull();
});

it('02: ranks a confirmed-empty recovery cohort separately and never counts no-response outcomes as success', () => {
  const stats = createRoutingShadowStats();
  record(stats, flow, models[0], 30);
  record(stats, flow, models[1], 30, { outcome: 'empty' });
  record(stats, flow, models[0], 30, { attemptKind: 'retry_empty', outcome: 'empty' });
  record(stats, flow, models[1], 30, { attemptKind: 'retry_empty' });
  expect(shadowRoutingBaseline(flow, stats.snapshot(flow, models, 'primary', 0))).toEqual(models);
  expect(shadowRoutingBaseline(flow, stats.snapshot(flow, models, 'retry_empty', 0))).toEqual(models.toReversed());
  expect(shadowRetryReason(undefined, 'empty_text')).toBe('retry_empty');
  expect(classifyShadowProviderOutcome({ status: 'FAILED' })).toBeNull();
});

it('04: reports aggregate cooling without sending credential labels or changing the actual route', async () => {
  const stats = createRoutingShadowStats();
  record(stats, flow, models[0], 30, { attemptKind: 'retry_limited' });
  record(stats, flow, models[1], 30, { attemptKind: 'retry_limited', outcome: 'limited' });
  const decide = vi.fn(async () => ({ status: 200, data: { answers: { model: { type: 'choice', choice: 'option_1', confidence: 0.86 },
    cooldown: { type: 'choice', choice: 'investigate_model_limits', confidence: 0.88 } } } }));
  const shadow = createRoutingShadow({ stats, decide });
  const input = { candidates: models, actualModel: models[0], attemptKind: 'retry_limited', shape: 0,
    foregroundCredentialId: 'actual-foreground', observedCooling: { modelCoolingKeyCount: 3, keyCoolingModelCount: 1,
      leakedCredentialId: 'do-not-send' } };
  shadow.compare(flow, input);
  expect(shadow.reports()[0]).toMatchObject({ decisionModel: null, actualModel: models[0], keyOrModel: 'investigate_model_limits' });
  shadow.compare(flow, input);
  await shadow.flush();
  expect(shadow.reports()[0]).toMatchObject({ decisionModel: models[1], baseline: models[0], actualModel: models[0], decisionKeyOrModel: 'investigate_model_limits' });
  expect(decide).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(decide.mock.calls[0][0])).not.toMatch(/fixture-key|actual-foreground|do-not-send|test-credential/);
});

it('05: separates first visible text from overall completion and rejects incomparable measures', () => {
  const stats = createRoutingShadowStats();
  record(stats, voice, models[0], 30, { elapsedMs: 1500, firstTextMs: 1200 });
  record(stats, voice, models[1], 30, { elapsedMs: 1500, firstTextMs: 150 });
  const rows = stats.snapshot(voice, models, 'primary', 0);
  expect(rows.map(row => [row.firstTextP95UpperMs, row.successfulLatencyP95UpperMs])).toEqual([[2000, 2000], [250, 2000]]);
  expect(shadowRoutingBaseline(voice, rows)).toEqual(models.toReversed());
  expect(shadowRoutingBaseline(voice, [{ ...rows[0], firstTextSamples: 0 }, rows[1]])).toEqual(models);
});

it('never invents a winner if Decision 2 returns an unlisted option', async () => {
  const stats = createRoutingShadowStats();
  for (const model of models) record(stats, flow, model, 30);
  const shadow = createRoutingShadow({ stats, decide: async () => ({ status: 200, data: { answers: { model: {
      type: 'choice', choice: 'option_9', confidence: 1,
    } } } }) });
  shadow.compare(flow, { candidates: models, actualModel: models[0], shape: 0, attemptKind: 'primary' });
  await shadow.flush();
  expect(shadow.reports()[0].decisionModel).toBeNull();
});
