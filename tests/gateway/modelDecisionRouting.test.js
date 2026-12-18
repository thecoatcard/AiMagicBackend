import { expect, it, vi } from 'vitest';
import { createModelDecisionRanker, DECISION_MODEL } from '../../src/gateway/modelDecisionRouting.js';
import { markEmptyModelReply, MODEL_DEMOTE_MS, orderModels, resetProviderHealth } from '../../src/gateway/providerHealth.js';

const route = { product: 'flow', operation: 'flow_cleanup', kind: 'generate', text: 'never send this' };
const models = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.1-pro'];
const probabilities = { option_0: 0.15, option_1: 0.65, option_2: 0.2 };
const lease = { credentialId: 'decision-only' };
const response = (overrides = {}) => ({ status: 200, data: { answers: { model: {
  type: 'choice', choice: 'option_1', probabilities, confidence: 0.65, ...overrides,
} } } });

function fixture() {
  const deps = { acquire: vi.fn(async () => lease), material: vi.fn(async () => 'fixture'),
    release: vi.fn(async () => {}), decide: vi.fn(async () => response()), poolMode: () => 'enforce' };
  return { ...deps, ...createModelDecisionRanker(deps) };
}

it('warms without blocking and coalesces requests; ranks primary and fallback by score', async () => {
  const f = fixture();
  let complete;
  f.decide.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  expect(f.rank(route, models, 'foreground')).toEqual(models);
  expect(f.rank(route, models, 'foreground')).toEqual(models);
  expect(f.acquire).toHaveBeenCalledExactlyOnceWith({ product: 'shared', ttlMs: 20_000, excludeIds: ['foreground'] });
  await Promise.resolve();
  await Promise.resolve();
  const [, payload, tuning] = f.decide.mock.calls[0];
  expect(payload.model).toBe(DECISION_MODEL);
  expect(JSON.parse(payload.input)).toEqual({ product: 'flow', operation: 'flow_cleanup', kind: 'generate' });
  expect(tuning.timeoutMs).toBe(2500);
  complete(response());
  await f.flush();
  expect(f.release).toHaveBeenCalledExactlyOnceWith(lease);
  expect(f.rank(route, models)).toEqual([models[1], models[2], models[0]]);
  expect(f.rank(route, models.filter(m => m !== models[1]))).toEqual([models[0], models[2]]);
  await f.flush();
});

it.each([
  { choice: 'unknown' }, { confidence: 0.1 }, { confidence: 1.2 },
  { probabilities: { ...probabilities, option_3: 0.1 } },
  { probabilities: { ...probabilities, option_2: 0.75 } },
  { probabilities: { ...probabilities, option_2: NaN } },
])('ignores malformed or uncertain Decisions API output: %j', async invalid => {
  const f = fixture();
  f.decide.mockResolvedValueOnce(response(invalid));
  f.rank(route, models);
  await f.flush();
  expect(f.rank(route, models)).toEqual(models);
  expect(f.decide).toHaveBeenCalledTimes(1);
  expect(f.release).toHaveBeenCalledExactlyOnceWith(lease);
});

it('falls back and backs off after errors without changing another operation', async () => {
  const f = fixture();
  f.decide.mockRejectedValueOnce(new Error('offline'));
  f.rank(route, models);
  await f.flush();
  expect(f.rank(route, models)).toEqual(models);
  expect(f.rank({ ...route, operation: 'flow_command' }, models)).toEqual(models);
  expect(f.decide).toHaveBeenCalledTimes(1);
  expect(f.release).toHaveBeenCalledExactlyOnceWith(lease);
});

it('skips single candidates and non-text operations', async () => {
  const f = fixture();
  expect(f.rank(route, models.slice(0, 1))).toEqual(models.slice(0, 1));
  expect(f.rank({ ...route, kind: 'speak' }, models)).toEqual(models);
  expect(f.acquire).not.toHaveBeenCalled();
});

it('demotes repeated verified empty replies in just the same operation and request shape', () => {
  resetProviderHealth();
  try {
    markEmptyModelReply(models[0], 'flow/cleanup/no-tools', 100);
    expect(orderModels(models, 100, 'flow/cleanup/no-tools')).toEqual(models);
    markEmptyModelReply(models[0], 'flow/cleanup/no-tools', 101);
    expect(orderModels(models, 102, 'flow/cleanup/no-tools')).toEqual([models[1], models[2], models[0]]);
    expect(orderModels(models, 102, 'flow/chat/no-tools')).toEqual(models);
    expect(orderModels(models, 101 + MODEL_DEMOTE_MS, 'flow/cleanup/no-tools')).toEqual(models);
  } finally { resetProviderHealth(); }
});
