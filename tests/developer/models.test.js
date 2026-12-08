import { describe, expect, it } from 'vitest';
import { DEVELOPER_MODELS, resolveDeveloperModel } from '../../src/developer/models.js';
import { GATEWAY_CAPABILITY_PROFILES } from '../../src/gateway/capabilityPolicy.js';

describe('developer model aliases', () => {
  it('exposes exactly the two public aliases and maps supported operations', () => {
    expect(Object.keys(DEVELOPER_MODELS)).toEqual(['aimagic-fast', 'aimagic-embed']);
    expect(resolveDeveloperModel('aimagic-fast', 'chat'))
      .toEqual({ operation: 'api_chat', gatewayModel: 'text_fast' });
    expect(resolveDeveloperModel('aimagic-fast', 'generate'))
      .toEqual({ operation: 'api_generate', gatewayModel: 'text_fast' });
    expect(resolveDeveloperModel('aimagic-embed', 'embeddings'))
      .toEqual({ operation: 'api_embed', gatewayModel: 'embed_default' });
  });

  it('derives public limits from the API profiles', () => {
    const { api_chat: chat, api_generate: generate, api_embed: embed } = GATEWAY_CAPABILITY_PROFILES.api;
    const { maxHistoryBytes, maxSystemBytes } = chat.context;
    expect(DEVELOPER_MODELS['aimagic-fast'].contract).toEqual({
      context_tokens: Math.ceil((chat.maxInputBytes + maxHistoryBytes + maxSystemBytes) / 3),
      max_output_tokens: chat.maxOutputTokens,
      input: ['text', 'image'],
      streaming: true,
    });
    expect(chat.maxOutputTokens).toBe(generate.maxOutputTokens);
    expect(DEVELOPER_MODELS['aimagic-embed'].contract).toEqual({
      dimensions: embed.embed.dimensions,
      max_inputs: embed.embed.maxTexts,
    });
  });

  it('returns null for unknown aliases, inherited keys and unsupported operations', () => {
    expect(resolveDeveloperModel('unknown', 'chat')).toBeNull();
    expect(resolveDeveloperModel('text_fast', 'chat')).toBeNull();
    expect(resolveDeveloperModel('constructor', 'chat')).toBeNull();
    expect(resolveDeveloperModel('aimagic-fast', 'toString')).toBeNull();
    expect(resolveDeveloperModel(null, 'chat')).toBeNull();
  });

  it('does not resolve aimagic-embed for chat', () => {
    expect(resolveDeveloperModel('aimagic-embed', 'chat')).toBeNull();
    expect(resolveDeveloperModel('aimagic-fast', 'embeddings')).toBeNull();
  });
});
