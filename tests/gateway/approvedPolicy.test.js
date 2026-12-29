import { describe, expect, it } from 'vitest';
import { SCREEN_JPEG } from '../helpers/androidScreenFixture.js';
import {
  assertValidGatewayProfiles,
  authorizeGatewayCapability,
  GATEWAY_CAPABILITY_PROFILES as profiles,
  GATEWAY_POLICY_VERSION,
} from '../../src/gateway/capabilityPolicy.js';

const entries = Object.entries(profiles).flatMap(([product, operations]) =>
  Object.entries(operations).map(([operation, profile]) => ({ product, operation, profile })));

function inputFor(profile) {
  if (profile.androidScreenHelpOnly) return { text: 'describe_screen', images: [{ mimeType: 'image/jpeg', data: SCREEN_JPEG }] };
  if (profile.outputSchema === 'android_next_step') return { text:JSON.stringify({
    version:1,taskId:'3cdc5326-2007-4f53-8c97-c42603049abc',observationId:'3cdc5326-2007-4f53-8c97-c42603049def',
    goal:'search',stage:'unknown',loading:false,targets:[],previous:{action:'none',outcome:'none'},
  }) };

  return profile.kind === 'embed' ? { texts: ['hello'] } : { text: 'hello' };
}

describe('approved gateway policy table', () => {
  it('covers the five existing products plus the opt-in Android product and passes the schema check', () => {
    expect(Object.keys(profiles).sort()).toEqual(['api', 'dictation', 'flow', 'flow_android', 'interview', 'web']);
    expect(() => assertValidGatewayProfiles(profiles)).not.toThrow();
  });

  it('is versioned, deeply frozen, and maps every alias to a provider model', () => {
    expect(Object.isFrozen(profiles.web.web_chat.limits)).toBe(true);
    expect(Object.isFrozen(profiles.web)).toBe(true);
    for (const { profile } of entries) {
      expect(profile.version).toBe(GATEWAY_POLICY_VERSION);
      expect(profile.providerModels[profile.models[0]]).toMatch(/^gemini-/);
    }
    expect(profiles.web.web_embed.providerModels.embed_default).toBe('gemini-embedding-2');
    expect(profiles.flow.flow_cleanup.providerModels.text_fast).toBe('gemini-3.5-flash-lite');
  });

  it.each(entries)('allows the approved alias for $product/$operation', ({ product, operation, profile }) => {
    const result = authorizeGatewayCapability(
      { product, operation, model: profile.models[0], input: inputFor(profile), tools: [] }, profiles);
    expect(result).toEqual({ allowed: true, profile });
  });

  it.each(entries)('denies a wrong model for $product/$operation', ({ product, operation, profile }) => {
    const result = authorizeGatewayCapability(
      { product, operation, model: 'gemini-3-5-flash-lite', input: inputFor(profile) }, profiles);
    expect(result).toEqual({ allowed: false, reason: 'model_not_allowed' });
  });

  it('denies the embedding alias on a text operation and the reverse', () => {
    expect(authorizeGatewayCapability({ product: 'web', operation: 'web_chat', model: 'embed_default' }, profiles).allowed).toBe(false);
    expect(authorizeGatewayCapability({ product: 'web', operation: 'web_embed', model: 'text_fast' }, profiles).allowed).toBe(false);
  });

  it('denies an operation under the wrong product or an unknown one', () => {
    const base = { model: 'text_fast', input: { text: 'hello' } };
    expect(authorizeGatewayCapability({ ...base, product: 'web', operation: 'flow_chat' }, profiles).reason).toBe('policy_unavailable');
    expect(authorizeGatewayCapability({ ...base, product: 'interview', operation: 'flow_cleanup' }, profiles).reason).toBe('policy_unavailable');
    expect(authorizeGatewayCapability({ ...base, product: 'dictation_android', operation: 'dictation_cleanup' }, profiles).reason).toBe('policy_unavailable');
    expect(authorizeGatewayCapability({ ...base, product: 'web', operation: 'nope' }, profiles).reason).toBe('policy_unavailable');
  });

  it('allows only the named google_search tool and only where approved', () => {
    const search = { product: 'flow', operation: 'flow_ask', model: 'text_fast', input: { text: 'q' } };
    expect(authorizeGatewayCapability({ ...search, tools: ['google_search'] }, profiles).allowed).toBe(true);
    expect(authorizeGatewayCapability({ ...search, tools: ['code_execution'] }, profiles).reason).toBe('tool_not_allowed');
    expect(authorizeGatewayCapability({ ...search, tools: [{ googleSearch: {} }] }, profiles).reason).toBe('tool_not_allowed');
    expect(authorizeGatewayCapability({ ...search, operation: 'flow_cleanup', tools: ['google_search'] }, profiles).reason).toBe('tool_not_allowed');
    expect(authorizeGatewayCapability({ ...search, product: 'web', operation: 'web_chat', tools: ['google_search'] }, profiles).reason).toBe('tool_not_allowed');
  });

  it('denies input over the byte limit and counts UTF-8 bytes', () => {
    const profile = profiles.dictation.dictation_cleanup;
    const request = { product: 'dictation', operation: 'dictation_cleanup', model: 'text_fast' };
    expect(authorizeGatewayCapability({ ...request, input: { text: 'a'.repeat(profile.maxInputBytes) } }, profiles).allowed).toBe(true);
    expect(authorizeGatewayCapability({ ...request, input: { text: 'a'.repeat(profile.maxInputBytes + 1) } }, profiles).reason).toBe('input_too_large');
    // The euro sign is 3 bytes.
    expect(authorizeGatewayCapability({ ...request, input: { text: '€'.repeat(profile.maxInputBytes / 3 + 1) } }, profiles).reason).toBe('input_too_large');
    const embed = { product: 'web', operation: 'web_embed', model: 'embed_default' };
    expect(authorizeGatewayCapability({ ...embed, input: { texts: ['a'.repeat(20 * 1024), 'b'.repeat(20 * 1024)] } }, profiles).reason).toBe('input_too_large');
  });

  it('keeps numeric limits bounded and consistent', () => {
    for (const { profile } of entries) {
      expect(profile.leaseTtlSeconds * 1000).toBeGreaterThan(profile.maxProviderMs);
      if (profile.maxOutputTokens === null) expect(profile.maxInputBytes).toBe(Number.MAX_SAFE_INTEGER);
      else expect(profile.maxInputBytes).toBeLessThanOrEqual(48 * 1024);
      expect(profile.limits.concurrent).toBeLessThanOrEqual(4);
      expect(profile.quotaTtlSeconds).toBe(3600);
      if (profile.kind === 'stream') expect(profile.stream.maxEvents).toBeGreaterThanOrEqual(3);
    }
    expect(profiles.web.web_embed.embed).toEqual({ dimensions: 768, maxTexts: 32 });
  });

  it('gives interview room for a Live session plus an answer, its review and a busy hour', () => {
    // Live, answer and review run together, and every request adds its output cap to the hourly token total.
    for (const operation of ['interview_chat', 'interview_answer', 'interview_agent']) {
      const { limits } = profiles.interview[operation];
      expect(limits.concurrent).toBe(4);
      expect(limits.tokens).toBeGreaterThanOrEqual(2_000_000);
      expect(limits.requests).toBeGreaterThanOrEqual(600);
    }
    // The counters are shared per product, so Live must fit wherever the text operations do.
    expect(profiles.interview.interview_chat.limits).toEqual(profiles.interview.interview_answer.limits);
  });

  it('rejects a broken table', () => {
    const broken = { web: { web_chat: { ...profiles.web.web_chat, providerModels: {} } } };
    expect(() => assertValidGatewayProfiles(broken)).toThrow(/provider model/);
    const noLimit = { web: { web_chat: { ...profiles.web.web_chat, limits: { requests: 1, tokens: 0, concurrent: 1 } } } };
    expect(() => assertValidGatewayProfiles(noLimit)).toThrow(/limits.tokens/);
  });
});
