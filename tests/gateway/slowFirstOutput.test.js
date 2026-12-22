import { afterEach, expect, it } from 'vitest';
import { markSlowFirstOutput, isModelDemoted, orderModels, resetProviderHealth } from '../../src/gateway/providerHealth.js';

afterEach(resetProviderHealth);
it('demotes only the observed route/shape, restores it on expiry and leaves it as a last resort', () => {
  markSlowFirstOutput('gemini-helium', 'flow/flow_chat/greeting', 1000);
  const candidates = ['gemini-helium', 'gemini-3.5-flash-lite'];
  expect(orderModels(candidates, 1001, 'flow/flow_chat/greeting')).toEqual([...candidates].reverse());
  expect(orderModels(candidates, 1001, 'flow/flow_chat/files')).toEqual(candidates);
  expect(orderModels(['gemini-helium'], 1001, 'flow/flow_chat/greeting')).toEqual(['gemini-helium']);
  expect(isModelDemoted('gemini-helium', 31_001, 'flow/flow_chat/greeting')).toBe(false);
});
it('extends cooldown after a repeated stall without poisoning another model', () => {
  markSlowFirstOutput('gemini-helium', 'flow/chat', 1000);
  markSlowFirstOutput('gemini-helium', 'flow/chat', 2000);
  expect(isModelDemoted('gemini-helium', 90_000, 'flow/chat')).toBe(true);
  expect(isModelDemoted('gemini-3.5-flash-lite', 90_000, 'flow/chat')).toBe(false);
  expect(isModelDemoted('gemini-helium', 122_001, 'flow/chat')).toBe(false);
});