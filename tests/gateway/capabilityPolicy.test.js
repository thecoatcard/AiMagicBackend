import { describe, expect, it } from 'vitest';
import { authorizeGatewayCapability } from '../../src/gateway/capabilityPolicy.js';

const profiles = {
  web: {
    generate: { models: ['chat-default'], tools: ['search'] },
  },
};
const request = { product: 'web', operation: 'generate', model: 'chat-default' };

describe('authorizeGatewayCapability()', () => {
  it('fails closed when no approved product operation profile exists', () => {
    expect(authorizeGatewayCapability({ product: 'web', operation: 'generate', model: 'chat-default' }))
      .toEqual({ allowed: false, reason: 'policy_unavailable' });
  });

  it('requires an approved alias and named tool', () => {
    expect(authorizeGatewayCapability({ product: 'web', operation: 'generate', model: 'other' }, profiles))
      .toEqual({ allowed: false, reason: 'model_not_allowed' });
    expect(authorizeGatewayCapability({ product: 'web', operation: 'generate', model: 'chat-default', tools: ['code'] }, profiles))
      .toEqual({ allowed: false, reason: 'tool_not_allowed' });
    expect(authorizeGatewayCapability({ product: 'web', operation: 'generate', model: 'chat-default', tools: [{ functionDeclarations: [] }] }, profiles))
      .toEqual({ allowed: false, reason: 'tool_not_allowed' });
  });

  it('only admits an operation with an explicit matching profile', () => {
    expect(authorizeGatewayCapability({ product: 'web', operation: 'generate', model: 'chat-default', tools: ['search'] }, profiles))
      .toMatchObject({ allowed: true, profile: profiles.web.generate });
  });

  it.each([
    Object.create(profiles),
    { web: Object.create(profiles.web) },
    { web: { generate: Object.create(profiles.web.generate) } },
    { web: { generate: { models: ['chat-default'], tools: [42] } } },
    { web: { generate: { models: new Array(1), tools: [] } } },
    { web: { generate: { models: ['chat-default'], tools: new Array(1) } } },
    { web: { generate: { models: ['chat-default'], tools: [' '] } } },
  ])('denies malformed or inherited profile entries', invalidProfiles => {
    expect(authorizeGatewayCapability(request, invalidProfiles))
      .toEqual({ allowed: false, reason: 'policy_unavailable' });
  });

  it('does not read policy accessors', () => {
    const policy = {
      web: {
        generate: {
          get models() { throw new Error('Unexpected property access'); },
          tools: [],
        },
      },
    };
    expect(authorizeGatewayCapability(request, policy))
      .toEqual({ allowed: false, reason: 'policy_unavailable' });
  });

  it('rejects missing tool slots even if an inherited index supplies a name', () => {
    const tools = Object.setPrototypeOf(new Array(1), { 0: 'search' });
    expect(authorizeGatewayCapability({ ...request, tools }, profiles))
      .toEqual({ allowed: false, reason: 'tool_not_allowed' });
  });

  it('does not rely on array methods supplied with a request or profile', () => {
    const models = Object.assign(['chat-default'], { includes: () => true });
    const tools = Object.assign(['unknown'], { every: () => true });
    expect(authorizeGatewayCapability({ ...request, model: 'other' }, {
      web: { generate: { models, tools: [] } },
    })).toEqual({ allowed: false, reason: 'model_not_allowed' });
    expect(authorizeGatewayCapability({ ...request, tools }, profiles))
      .toEqual({ allowed: false, reason: 'tool_not_allowed' });
  });

  it('preserves no-tools operations and accepts objects with a null prototype', () => {
    const profile = Object.assign(Object.create(null), { models: ['chat-default'], tools: [] });
    const policy = Object.assign(Object.create(null), { web: { generate: profile } });
    expect(authorizeGatewayCapability(request, policy)).toEqual({ allowed: true, profile });
    expect(authorizeGatewayCapability({ ...request, tools: [] }, policy)).toEqual({ allowed: true, profile });
    expect(authorizeGatewayCapability({ ...request, tools: null }, policy))
      .toEqual({ allowed: false, reason: 'tool_not_allowed' });
  });
});

describe('speak profiles', () => {
  it('lets flow and dictation read text aloud and blocks other products', async () => {
    const { GATEWAY_CAPABILITY_PROFILES: profiles, authorizeGatewayCapability: authorize } = await import('../../src/gateway/capabilityPolicy.js');
    const ask = (product, operation, text = 'hi') => authorize({ product, operation, model: 'tts_default', input: { text } }, profiles);
    expect(ask('flow', 'flow_speak').allowed).toBe(true);
    expect(ask('dictation', 'dictation_speak').allowed).toBe(true);
    expect(ask('web', 'flow_speak').allowed).toBe(false);
    expect(ask('flow', 'flow_speak', 'x'.repeat(4801)).reason).toBe('input_too_large');
  });
});
