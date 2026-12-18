import { afterEach, expect, it } from 'vitest';
import { markModelFailed, MODEL_DEMOTE_MS, observedRecoveryEpoch, resetProviderHealth } from '../../src/gateway/providerHealth.js';
import { captureRecoveryPair, compareRecoveredModels, recoveryPairCurrent } from '../../src/gateway/modelRecoveryShadow.js';

const at = 10_000;
const expires = at + MODEL_DEMOTE_MS;
const recent = () => expires + 100;
const models = ['old-model', 'stable-model'];

afterEach(resetProviderHealth);

it('only captures an elapsed global cooldown with a stable incumbent', () => {
  expect(observedRecoveryEpoch(models[0], recent())).toBeNull();
  markModelFailed(models[0], at);
  expect(captureRecoveryPair(models, { clock: at + 10 })).toBeNull();
  expect(captureRecoveryPair([models[0]], { clock: recent() })).toBeNull();
  expect(captureRecoveryPair(models, { clock: recent() })).toMatchObject({ candidate: models[0], incumbent: models[1], epoch: expires });
  expect(observedRecoveryEpoch(models[0], expires + 15 * 60_000)).toBeNull();
});

it('rejects a second demotion or an unhealthy incumbent; never carries the previous session forward', () => {
  markModelFailed(models[0], at);
  const pair = captureRecoveryPair(models, { clock: recent() });
  markModelFailed(models[1], recent());
  expect(recoveryPairCurrent(pair, recent())).toBe(false);
  markModelFailed(models[0], recent());
  expect(recoveryPairCurrent(pair, recent() + MODEL_DEMOTE_MS + 1)).toBe(false);
});

const row = (model, samples, ok, ms) => ({ model, samples, ok, successfulLatencyP95UpperMs: ms });
it('requires both fresh cohorts and checks quality and latency before making a recommendation', () => {
  markModelFailed(models[0], at);
  const pair = captureRecoveryPair(models, { clock: recent() });
  const incumbent = row(models[1], 40, 40, 1000);
  const evaluate = candidate => compareRecoveredModels({ pair, rows: [candidate, incumbent], now: recent });
  expect(evaluate(row(models[0], 29, 29, 500)).status).toBe('insufficient_evidence');
  expect(evaluate(row(models[0], 40, 40, null)).status).toBe('insufficient_evidence');
  expect(evaluate(row(models[0], 40, 40, 1500)).baseline).toBe('observe');
  expect(evaluate(row(models[0], 40, 38, 800)).baseline).toBe('observe');
  expect(evaluate(row(models[0], 40, 40, 1100)).baseline).toBe('review_model_restoration');
});
