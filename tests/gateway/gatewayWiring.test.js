import { beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { GATEWAY_CAPABILITY_PROFILES as profiles } from '../../src/gateway/capabilityPolicy.js';
import {
  isKeyCooling, isModelDemoted, markRateLimited, orderModels, resetProviderHealth,
} from '../../src/gateway/providerHealth.js';
import { clearRejectedModels } from '../../src/gateway/textModelSelection.js';
import { createGatewayWiring, estimateTokens } from '../../src/gateway/gatewayWiring.js';
import { getActiveCredentialMaterial } from '../../src/db/credentials.js';
import { generateContent } from '../../src/services/gemini.js';

vi.mock('../../src/db/credentials.js', async importOriginal => ({
  ...await importOriginal(), getActiveCredentialMaterial: vi.fn(),
}));
vi.mock('../../src/services/gemini.js', async importOriginal => ({
  ...await importOriginal(), generateContent: vi.fn(),
}));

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
  beforeEach(() => resetProviderHealth());

  it('prepares API and fast app requests from the shared inventory even when their caches are cold', async () => {
    const previousMode = config.gatewaySharedPoolMode;
    config.gatewaySharedPoolMode = 'enforce';
    try {
      const ring = { selectCached: vi.fn(() => null), select: vi.fn(async () => null) };
      const selectCredential = vi.fn(async () => credentialId);
      const wiring = createGatewayWiring({ ring, selectCredential, fastPathFor: () => true });

      const api = context('api', 'api_embed', { texts: ['hello'] });
      api.input.model = 'embed_default';
      await expect(wiring.prepareEmbed(api)).resolves.toMatchObject({ credentialId });
      await expect(wiring.prepare(context('flow', 'flow_cleanup', { text: 'hello' })))
        .resolves.toMatchObject({ credentialId });
      expect(selectCredential.mock.calls).toEqual([[{ product: 'shared' }], [{ product: 'shared' }]]);
      expect(ring.selectCached).not.toHaveBeenCalled();
      expect(ring.select).not.toHaveBeenCalled();
    } finally {
      config.gatewaySharedPoolMode = previousMode;
    }
  });

  it('applies a task override only to its operation and keeps the text fallback chain', async () => {
    vi.mocked(getActiveCredentialMaterial).mockResolvedValue('fixture');
    vi.mocked(generateContent).mockResolvedValue({ status: 200, data: {
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
    } });
    const wiring = createGatewayWiring({ selectCredential: async () => credentialId,
      getAssignedModel: async (product, operation) => product === 'flow' && operation === 'flow_cleanup' ? 'chosen-model' : null,
      resolveTextModels: async () => ['fallback-model'],
    });
    const selected = await wiring.prepare(context('flow', 'flow_cleanup', { text: 'hi' }));
    await selected.dispatch({ credentialId, signal });
    const retry = await selected.retry({ providerStatus: 404 });
    await retry.dispatch({ credentialId, signal });
    const other = await wiring.prepare(context('flow', 'flow_command', { text: 'hi' }));
    await other.dispatch({ credentialId, signal });
    expect(vi.mocked(generateContent).mock.calls.map(call => call[1])).toEqual(['chosen-model', 'fallback-model', 'fallback-model']);
  });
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
        units: { requests: 1, tokens: 2 + profile.outputReservationTokens, concurrent: 1 },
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

  it('retries a 5xx once on another key, and switches models on 400', async () => {
    const secondId = '6eb84de7-ae70-425d-a99d-69884f34837e';
    const selectCredential = vi.fn(async ({ excludeIds = [] }) => excludeIds.length ? secondId : credentialId);
    const wiring = createGatewayWiring({ selectCredential,
      resolveTextModels: async () => ['model-one', 'model-two', 'model-three'],
    });
    const prepared = await wiring.prepareStream(context('web', 'web_chat', { text: 'hello' }));
    const second = await prepared.retry({ providerStatus: 503 });
    expect(second.credentialId).toBe(secondId);
    // The same model already used its one 5xx retry, so the next 503 moves to model two.
    const third = await prepared.retry({ providerStatus: 503 });
    expect(third.credentialId).toBe(credentialId);
    const fourth = await prepared.retry({ providerStatus: 400 });
    expect(fourth.credentialId).toBe(credentialId);
    expect(await prepared.retry({ providerStatus: 400 })).toBeNull();
  });

  it('allows up to five keys per model for credential failures', async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);
    let next = 1;
    const selectCredential = vi.fn(async ({ excludeIds = [] }) => (excludeIds.length ? ids[next++] : ids[0]));
    const wiring = createGatewayWiring({ selectCredential, resolveTextModels: async () => ['model-one', 'model-two'] });
    const prepared = await wiring.prepare(context('web', 'web_chat', { text: 'hello' }));
    prepared.credentialId = ids[0];
    for (let i = 1; i <= 4; i++) {
      expect((await prepared.retry({ providerStatus: 429 })).credentialId).toBe(ids[i]);
    }
    // Five keys tried: the next failure moves to the second model.
    const fresh = await prepared.retry({ providerStatus: 429 });
    expect(selectCredential).toHaveBeenLastCalledWith({ product: 'web' });
    expect(fresh.credentialId).toBe(ids[0]);
  });

  it('quarantines a key the provider rejected and cools a key only when it is out on several models', async () => {
    const quarantineKey = vi.fn().mockResolvedValue(true);
    const cooldownKey = vi.fn().mockResolvedValue(true);
    const wiring = createGatewayWiring({ selectCredential: async () => credentialId, quarantineKey, cooldownKey,
      resolveTextModels: async () => ['model-one', 'model-two'] });
    const prepared = await wiring.prepare(context('web', 'web_chat', { text: 'hello' }));
    await prepared.retry({ providerStatus: 403, providerErrorClass: 'KEY_LEAKED', credentialId });
    expect(quarantineKey).toHaveBeenCalledWith(credentialId, 'KEY_LEAKED');
    // First 429 cools only the pair (key, model). The key stays usable for other models.
    const limited = await wiring.prepare(context('web', 'web_chat', { text: 'hello' }));
    await limited.retry({ providerStatus: 429, providerErrorClass: 'RATE_LIMITED', credentialId });
    expect(cooldownKey).not.toHaveBeenCalled();
    expect(isKeyCooling(credentialId, 'model-one')).toBe(true);
    expect(isKeyCooling(credentialId, 'model-two')).toBe(false);
    // The retry moved to model-two. A 429 there too means the key itself is out.
    await limited.retry({ providerStatus: 429, providerErrorClass: 'RATE_LIMITED', credentialId }).catch(() => {});
    expect(cooldownKey).toHaveBeenCalledWith(credentialId);
    await prepared.retry({ providerStatus: 503, providerErrorClass: 'OTHER', credentialId }).catch(() => {});
    await prepared.retry({ providerStatus: 500, credentialId }).catch(() => {});
    expect(quarantineKey).toHaveBeenCalledTimes(1);
    expect(cooldownKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the preferred model first and moves it behind only while it is failing', async () => {
    const other = '2a9f0f2c-9b0e-4b1e-8d5b-3f2f6f7e1a11';
    expect(orderModels(['model-one', 'model-two'])).toEqual(['model-one', 'model-two']);
    markRateLimited(credentialId, 'model-one');
    expect(isModelDemoted('model-one')).toBe(false);
    markRateLimited(other, 'model-one');
    expect(isModelDemoted('model-one')).toBe(true);
    expect(orderModels(['model-one', 'model-two'])).toEqual(['model-two', 'model-one']);
    resetProviderHealth();
    expect(orderModels(['model-one', 'model-two'])).toEqual(['model-one', 'model-two']);
  });

  it('picks another key when the first key is cooling for the first model', async () => {
    const other = '2a9f0f2c-9b0e-4b1e-8d5b-3f2f6f7e1a11';
    markRateLimited(credentialId, 'model-one');
    const select = vi.fn(async ({ excludeIds } = {}) => (excludeIds?.includes(credentialId) ? other : credentialId));
    const wiring = createGatewayWiring({ selectCredential: select, resolveTextModels: async () => ['model-one'] });
    const prepared = await wiring.prepare(context('web', 'web_chat', { text: 'hello' }));
    expect(prepared.credentialId).toBe(other);
  });

  it('keeps retrying when the health write fails', async () => {
    const quarantineKey = vi.fn().mockRejectedValue(new Error('db down'));
    const wiring = createGatewayWiring({ selectCredential: async () => credentialId, quarantineKey,
      resolveTextModels: async () => ['model-one', 'model-two'] });
    const prepared = await wiring.prepare(context('web', 'web_chat', { text: 'hello' }));
    await expect(prepared.retry({ providerStatus: 403, providerErrorClass: 'KEY_INVALID', credentialId }))
      .resolves.toMatchObject({ credentialId });
  });

  describe('capability aware model choice', () => {
    const chain = ['gemma-4-31b-it', 'gemini-2.5-flash', 'gemma-4-26b-a4b-it', 'gemini-2.5-flash-lite'];

    beforeEach(() => clearRejectedModels());

    async function modelsTried(input, tools = []) {
      const seen = [];
      const wiring = createGatewayWiring({
        selectCredential: async () => credentialId,
        resolveTextModels: async () => chain,
      });
      const prepared = await wiring.prepare(context('flow', 'flow_ask', input, tools));
      let next = { dispatch: prepared.dispatch };
      while (next) {
        seen.push(next);
        next = await prepared.retry({ providerStatus: 400 });
      }
      return seen.length;
    }

    it('skips Gemma models for a system instruction or tools', async () => {
      expect(await modelsTried({ text: 'hi' })).toBe(4);
      expect(await modelsTried({ text: 'hi', systemInstruction: 'Be brief' })).toBe(2);
      expect(await modelsTried({ text: 'hi' }, ['google_search'])).toBe(2);
    });

    it('skips a model that recently answered 400 for an unsupported feature', async () => {
      const wiring = createGatewayWiring({
        selectCredential: async () => credentialId,
        resolveTextModels: async () => ['model-one', 'model-two'],
      });
      const first = await wiring.prepare(context('flow', 'flow_ask', { text: 'hi' }));
      await first.retry({ providerStatus: 400, providerErrorClass: 'MODEL_UNSUPPORTED', credentialId });
      const second = await wiring.prepare(context('flow', 'flow_ask', { text: 'hi' }));
      // model-one is skipped, so model-two is first and there is no further model.
      expect(await second.retry({ providerStatus: 400 })).toBeNull();
    });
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

  it('estimates tokens from bytes and the Flow output reservation', () => {
    const generate = profiles.flow.flow_cleanup;
    expect(estimateTokens(generate, { text: 'a'.repeat(300) })).toBe(100 + generate.outputReservationTokens);
    expect(estimateTokens(generate, { text: '€'.repeat(10) })).toBe(10 + generate.outputReservationTokens);
    expect(estimateTokens(profiles.web.web_embed, { texts: ['abc', 'def'] })).toBe(2);
  });
});
