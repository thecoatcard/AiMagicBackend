import { expect, it } from 'vitest';
import { authorizeGatewayCapability, GATEWAY_CAPABILITY_PROFILES as profiles } from '../../src/gateway/capabilityPolicy.js';
import { parseGenerateInput } from '../../src/gateway/requestContract.js';
import { buildProviderOptions } from '../../src/gateway/geminiRequestOptions.js';

it('allows long Flow context while preserving other products and role validation', () => {
  const history = Array.from({ length: 150 }, (_, i) => ({ role: i % 2 ? 'model' : 'user', text: 'x'.repeat(2048) }));
  const raw = { text: 'x'.repeat(50000), systemInstruction: 's'.repeat(17000), history };
  const input = parseGenerateInput(raw, { providerContext: true });
  expect(input.history).toHaveLength(150);
  expect(parseGenerateInput({ text: 'test', history })).toBeNull();
  expect(parseGenerateInput({ text: 'test', history: [{ role: 'admin', text: 'a' }] }, { providerContext: true })).toBeNull();
  for (const [operation, profile] of Object.entries(profiles.flow)) {
    // flow_control is a bounded proposal call: no history, no long context.
    if (!['stream', 'generate'].includes(profile.kind) || operation === 'flow_control') continue;
    expect(authorizeGatewayCapability({ product: 'flow', operation, model: profile.models[0], input }).allowed).toBe(true);
    expect(buildProviderOptions(profile)).not.toHaveProperty('maxOutputTokens');
  }
  expect(buildProviderOptions(profiles.web.web_chat).maxOutputTokens).toBe(8192);
});
