import { describe, expect, it, vi } from 'vitest';
import { GATEWAY_CAPABILITY_PROFILES as profiles } from '../../src/gateway/capabilityPolicy.js';
import { createGatewayWiring, estimateTokens } from '../../src/gateway/gatewayWiring.js';

const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const signal = new AbortController().signal;

function context(product, operation, input, tools = []) {
  return {
    user: { product, email: 'user@test.com', installationId: 'i-1' },
    profile: profiles[product][operation],
    input: { operation, model: 'text_fast', input, tools },
    signal,
  };
}

describe('gateway wiring', () => {
  it('prepares generate with the approved limits and a credential for the product', async () => {
    const selectCredential = vi.fn().mockResolvedValue(credentialId);
    const { prepare } = createGatewayWiring({ selectCredential });
    const profile = profiles.flow.flow_cleanup;
    const prepared = await prepare(context('flow', 'flow_cleanup', { text: 'abcdef' }));

    expect(selectCredential).toHaveBeenCalledWith({ product: 'flow' });
    expect(prepared).toMatchObject({
      credentialId,
      maxProviderMs: profile.maxProviderMs,
      reservation: {
        limits: profile.limits,
        units: { requests: 1, tokens: 2 + profile.maxOutputTokens, concurrent: 1 },
        quotaTtlSeconds: 3600,
        leaseTtlSeconds: profile.leaseTtlSeconds,
      },
    });
    expect(prepared.dispatch).toBeTypeOf('function');
  });

  it('prepares embed with the approved dimensions', async () => {
    const { prepareEmbed } = createGatewayWiring({ selectCredential: async () => credentialId });
    const input = { operation: 'web_embed', model: 'embed_default', input: { texts: ['one', 'two'] } };
    const prepared = await prepareEmbed({
      user: { product: 'web' }, profile: profiles.web.web_embed, input, signal,
    });
    expect(prepared.reservation.units.tokens).toBe(2);
    expect(prepared.dispatch).toBeTypeOf('function');
    expect(prepared.maxProviderMs).toBe(30_000);
  });

  it('prepares stream with the profile stream caps', async () => {
    const { prepareStream } = createGatewayWiring({ selectCredential: async () => credentialId });
    const prepared = await prepareStream(context('web', 'web_chat', { text: 'hello' }));
    const { stream } = profiles.web.web_chat;
    expect(prepared.limits).toEqual({
      maxEvents: stream.maxEvents, maxEventBytes: stream.maxEventBytes,
      maxStreamBytes: stream.maxStreamBytes, drainTimeoutMs: stream.drainTimeoutMs,
    });
    expect(prepared.createDispatch).toBeTypeOf('function');
    expect(prepared.reservation.units.tokens).toBe(2 + 8192);
  });

  it('tries another key, then the next configured text model after a confirmed 403', async () => {
    const secondId = '6eb84de7-ae70-425d-a99d-69884f34837e';
    const selectCredential = vi.fn(async ({ excludeIds = [] }) => excludeIds.length ? secondId : credentialId);
    const wiring = createGatewayWiring({ selectCredential,
      resolveTextModels: async () => ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite'],
    });
    const prepared = await wiring.prepareStream(context('web', 'web_chat', { text: 'hello' }));
    const second = await prepared.retry({ providerStatus: 403 });
    expect(second.credentialId).toBe(secondId);
    expect(selectCredential).toHaveBeenCalledWith({ product: 'web', excludeIds: [credentialId] });
    const fallbackModel = await prepared.retry({ providerStatus: 404 });
    expect(fallbackModel.credentialId).toBe(credentialId);
    expect(fallbackModel.createDispatch).toBeTypeOf('function');
  });

  it('switches models on 400 and 503 without retrying the same model on another key', async () => {
    const secondId = '6eb84de7-ae70-425d-a99d-69884f34837e';
    const selectCredential = vi.fn(async ({ excludeIds = [] }) => excludeIds.length ? secondId : credentialId);
    const wiring = createGatewayWiring({ selectCredential,
      resolveTextModels: async () => ['model-one', 'model-two', 'model-three'],
    });
    const prepared = await wiring.prepareStream(context('web', 'web_chat', { text: 'hello' }));
    const second = await prepared.retry({ providerStatus: 503 });
    const third = await prepared.retry({ providerStatus: 400 });
    expect(second.credentialId).toBe(credentialId);
    expect(third.credentialId).toBe(credentialId);
    expect(selectCredential).toHaveBeenCalledTimes(3);
    expect(await prepared.retry({ providerStatus: 400 })).toBeNull();
  });

  it('returns null when no credential is free', async () => {
    const wiring = createGatewayWiring({ selectCredential: async () => null });
    expect(await wiring.prepare(context('flow', 'flow_cleanup', { text: 'hi' }))).toBeNull();
    expect(await wiring.prepareStream(context('web', 'web_chat', { text: 'hi' }))).toBeNull();
  });

  it('prepares a mapped tool request and refuses unmapped tool names without selecting a credential', async () => {
    const selectCredential = vi.fn().mockResolvedValue(credentialId);
    const { prepare } = createGatewayWiring({ selectCredential });

    const mapped = await prepare(context('flow', 'flow_ask', { text: 'hi' }, ['google_search']));
    expect(mapped).not.toBeNull();
    expect(selectCredential).toHaveBeenCalledTimes(1);

    selectCredential.mockClear();
    expect(await prepare(context('flow', 'flow_ask', { text: 'hi' }, ['unmapped_tool']))).toBeNull();
    expect(selectCredential).not.toHaveBeenCalled();
  });

  it('estimates tokens conservatively from bytes and the output cap', () => {
    const generate = profiles.flow.flow_cleanup;
    expect(estimateTokens(generate, { text: 'a'.repeat(300) })).toBe(100 + generate.maxOutputTokens);
    expect(estimateTokens(generate, { text: '€'.repeat(10) })).toBe(10 + generate.maxOutputTokens);
    expect(estimateTokens(profiles.web.web_embed, { texts: ['abc', 'def'] })).toBe(2);
  });
});
