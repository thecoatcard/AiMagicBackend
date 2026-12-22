import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { GATEWAY_CAPABILITY_PROFILES as profiles } from '../../src/gateway/capabilityPolicy.js';
import {
  isKeyCooling, isModelDemoted, markRateLimited, orderModels, resetProviderHealth,
} from '../../src/gateway/providerHealth.js';
import { clearRejectedModels } from '../../src/gateway/textModelSelection.js';
import { createGatewayWiring, estimateTokens } from '../../src/gateway/gatewayWiring.js';
import { createKeyRing } from '../../src/gateway/fast/keyRing.js';
import { executeFastRequest, flushFastFinishes } from '../../src/gateway/fast/executeFastRequest.js';
import { getActiveCredentialMaterial } from '../../src/db/credentials.js';
import { generateContent, streamGenerateContent } from '../../src/services/gemini.js';

vi.mock('../../src/db/credentials.js', async importOriginal => ({
  ...await importOriginal(), getActiveCredentialMaterial: vi.fn(),
}));
vi.mock('../../src/services/gemini.js', async importOriginal => ({
  ...await importOriginal(), generateContent: vi.fn(), streamGenerateContent: vi.fn(),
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

  it.each([
    ['explicit model incompatibility', { status: 400, data: { error: { message: 'System instruction not supported' } } }, true],
    ['confirmed empty completion', { status: 200, data: { candidates: [{ finishReason: 'STOP' }] } }, true],
    ['invalid key', { status: 401, data: { error: { message: 'Credential expired' } } }, false],
    ['uncategorized provider failure', { status: 503, data: {} }, false],
    ['rate limit without known model scope', { status: 429, data: {} }, false],
  ])('only reuses a leased key when safe: %s', async (_label, first, succeeds) => {
    const previousMode = config.gatewaySharedPoolMode;
    config.gatewaySharedPoolMode = 'off';
    clearRejectedModels();
    try {
      const fixtureKey = 'test-key-material';
      const ring = createKeyRing({ listIds: async () => [credentialId], loadMaterial: async () => fixtureKey });
      const wiring = createGatewayWiring({ ring, fastPathFor: () => true, quarantineKey: async () => {},
        resolveTextModels: async () => ['fixture-primary', 'fixture-alternate'] });
      const generate = vi.mocked(generateContent);
      generate.mockClear().mockResolvedValueOnce(first).mockResolvedValue({
        status: 200, data: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Recovered' }] } }] },
      });
      const requestContext = context('flow', 'flow_cleanup', { text: 'fixture', systemInstruction: 'fixture instruction' });
      const prepared = await wiring.prepare({ ...requestContext, fastPathEnabled: true });
      expect(prepared.credentialId).toBe(credentialId);
      const request = { product: 'flow', operation: 'flow_cleanup', accountEmail: 'user@test.com',
        installationId: 'i-1', idempotencyKey: 'fixture', payload: requestContext.input };
      const requestId = '8ab3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
      const finish = vi.fn().mockResolvedValue(undefined);
      const admit = async () => ({ status: 'created', createdMs: Date.now(), requestId, payloadHash: 'fixture',
        lease: { ...request, leaseToken: 'fixture-lease' } });
      const result = await executeFastRequest({
        request, ...prepared, maxProviderMs: 5000, signal: requestContext.signal,
      }, { admit, finish, ring });
      await flushFastFinishes();
      expect(result.status).toBe(succeeds ? 'succeeded' : 'failed');
      if (succeeds) expect(result.value).toBe('Recovered');
      expect(generate.mock.calls.map(([key, model]) => [key, model])).toEqual(succeeds
        ? [[fixtureKey, 'fixture-primary'], [fixtureKey, 'fixture-alternate']] : [[fixtureKey, 'fixture-primary']]);
    } finally {
      config.gatewaySharedPoolMode = previousMode;
      vi.mocked(generateContent).mockReset();
      clearRejectedModels();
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
  it('uses Decision ranking for eligible fallback slots and never promotes a demoted model', async () => {
    vi.mocked(generateContent).mockClear();
    vi.mocked(getActiveCredentialMaterial).mockResolvedValue('fixture');
    vi.mocked(generateContent).mockResolvedValue({ status: 200, data: {
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
    } });
    markRateLimited('rate-one', 'demoted-model');
    markRateLimited('rate-two', 'demoted-model');
    const rank = vi.fn((meta, ids) => [...ids].reverse());
    const recordAppliedReorder = vi.fn();
    const wiring = createGatewayWiring({ selectCredential: async () => credentialId,
      getAssignedModel: async () => 'owner-model',
      resolveTextModels: async () => ['demoted-model', 'fast-model', 'accurate-model', 'gemini-decision-2'],
      decisionRanker: { rank, recordAppliedReorder }, isDecisionEnabled: async()=>true,
    });
    const prepare = () => wiring.prepare(context('flow', 'flow_cleanup', { text: 'private prompt' }));
    const run = await prepare();
    await run.dispatch({ credentialId, signal });
    for (const expected of ['accurate-model', 'fast-model', 'demoted-model']) {
      const next = await run.retry({ providerStatus: 404, credentialId });
      await next.dispatch({ credentialId, signal });
      expect(vi.mocked(generateContent).mock.lastCall[1]).toBe(expected);
    }
    expect(vi.mocked(generateContent).mock.calls[0][1]).toBe('owner-model');
    expect(rank).toHaveBeenCalledExactlyOnceWith(
      { product: 'flow', operation: 'flow_cleanup', kind: 'generate', shape:0, contextSize:'short' }, ['fast-model', 'accurate-model'], credentialId);
    expect(recordAppliedReorder).toHaveBeenCalledOnce();
    rank.mockReturnValueOnce(['outside-model', 'fast-model']);
    const badRecommendation = await prepare();
    const next = await badRecommendation.retry({ providerStatus: 404, credentialId });
    await next.dispatch({ credentialId, signal });
    expect(vi.mocked(generateContent).mock.lastCall[1]).toBe('fast-model');
    expect(recordAppliedReorder).toHaveBeenCalledOnce();
    vi.mocked(generateContent).mockClear();
  });

  it('overlaps route configuration and credential preparation without a second selection', async () => {
    let pick, assignment, chain;
    const selectCredential = vi.fn(() => new Promise(resolve => { pick = resolve; }));
    const getAssignedModel = vi.fn(() => new Promise(resolve => { assignment = resolve; }));
    const resolveTextModels = vi.fn(() => new Promise(resolve => { chain = resolve; }));
    const wiring = createGatewayWiring({ selectCredential, getAssignedModel, resolveTextModels, decisionRanker:null });
    const prepared = wiring.prepareStream(context('flow','flow_chat',{ text:'fixture' }));
    try {
      expect(selectCredential).toHaveBeenCalledOnce();
      expect(getAssignedModel).toHaveBeenCalledOnce();
      expect(resolveTextModels).toHaveBeenCalledOnce();
    } finally {
      pick?.(credentialId); assignment?.(null); chain?.(['fixture-model']);
      // Also releases the serial baseline when validating a regression.
      await Promise.resolve(); await Promise.resolve();
      assignment?.(null); chain?.(['fixture-model']);
    }
    expect(await prepared).toMatchObject({ credentialId, createDispatch: expect.any(Function) });
    expect(selectCredential).toHaveBeenCalledOnce();
  });

  it('skips Gemma in a function-declaration stream and retains it for ordinary text', async () => {
    const stream = vi.mocked(streamGenerateContent);
    stream.mockReset().mockImplementation(async () => {
      const bodyStream = new PassThrough();
      bodyStream.end('data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n');
      return { status:200, bodyStream };
    });
    vi.mocked(getActiveCredentialMaterial).mockResolvedValue('fixture');
    const rank = vi.fn((_route, models) => models);
    const wiring = createGatewayWiring({ selectCredential:async()=>credentialId,
      resolveTextModels:async()=>['gemma-3-fixture','gemini-fast-fixture','gemini-reason-fixture'],
      decisionRanker:{rank},isDecisionEnabled:async()=>true });
    const run = async input => {
      const prepared = await wiring.prepareStream(context('flow','flow_chat',input));
      const sink = { start:vi.fn(async()=>{}), delta:vi.fn(async()=>{}), toolCall:vi.fn(async()=>{}) };
      await expect(prepared.createDispatch(sink)({ requestId:'7eb7fae2-ad22-4106-831a-8a4945814aa2', credentialId, signal }))
        .resolves.toMatchObject({ status:'SUCCEEDED' });
    };
    await run({ text:'fixture' });
    await run({ text:'fixture', toolProfile:'flow_apps', functionDeclarations:[
      { name:'run_app_tool', description:'fixture', parameters:{type:'object'} },
    ] });
    expect(stream.mock.calls.map(call=>call[1])).toEqual(['gemma-3-fixture','gemini-fast-fixture']);
    expect(rank.mock.calls[1][0]).toMatchObject({shape:2,contextSize:'short'});
    expect(rank.mock.calls[1][1]).toEqual(['gemini-fast-fixture','gemini-reason-fixture']);
  });

  it.each([
    ['flow_cleanup', {text:'hello'}, 0, 'short'],
    ['flow_ask', {text:'x'.repeat(3000)}, 0, 'medium'],
    ['flow_chat', {text:'hi',history:[{role:'user',text:'x'.repeat(17000)}]}, 0, 'long'],
    ['flow_solve', {text:'solve fixture',thinkingBudget:2000},32,'short'],
    ['flow_control', {text:'fixture'},4,'short'],
  ])('routes %s with only bounded request features and survives an unavailable ranker', async (operation,input,shape,contextSize)=>{
    const rank = vi.fn(()=>{throw new Error('fixture unavailable');});
    const wiring = createGatewayWiring({selectCredential:async()=>credentialId,
      resolveTextModels:async()=>['gemini-default','gemini-other'], decisionRanker:{rank},isDecisionEnabled:async()=>true});
    const request = context('flow',operation,input);
    const prepared = await (request.profile.kind === 'stream' ? wiring.prepareStream(request) : wiring.prepare(request));
    expect(prepared).toBeTruthy();
    expect(rank).toHaveBeenCalledWith({product:'flow', operation, kind:request.profile.kind,shape,contextSize},
      ['gemini-default','gemini-other'],credentialId);
  });

  it('uses the alternate first after repeated empty successes, only for that operation', async () => {
    vi.mocked(generateContent).mockClear();
    vi.mocked(getActiveCredentialMaterial).mockResolvedValue('fixture');
    vi.mocked(generateContent).mockResolvedValue({ status: 200, data: {
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
    } });
    const wiring = createGatewayWiring({ selectCredential: async () => credentialId,
      resolveTextModels: async () => ['preferred-model', 'alternate-model'],
    });
    const prepare = operation => wiring.prepare(context('flow', operation, { text: 'hello' }));
    for (let n = 0; n < 2; n++) {
      const run = await prepare('flow_cleanup');
      const recovery = await run.retry({ retryReason: 'empty_text', credentialId });
      await recovery.dispatch({ credentialId, signal });
      expect(vi.mocked(generateContent).mock.lastCall[1]).toBe('alternate-model');
    }
    const cleanup = await prepare('flow_cleanup');
    await cleanup.dispatch({ credentialId, signal });
    expect(vi.mocked(generateContent).mock.lastCall[1]).toBe('alternate-model');
    const command = await prepare('flow_command');
    await command.dispatch({ credentialId, signal });
    expect(vi.mocked(generateContent).mock.lastCall[1]).toBe('preferred-model');
    vi.mocked(generateContent).mockClear();
  });

  it('case 11 counts each primary provider verdict but not rotated fallback attempts', async () => {
    const observe = vi.fn();
    const keyShadow = { observe };
    const wiring = createGatewayWiring({ shadow: { observe: () => {}, compare: () => {} }, keyShadow,
      decisionRanker: null, selectCredential: async () => credentialId,
      resolveTextModels: async () => ['gemini-case11-a', 'gemini-case11-b'],
    });
    vi.mocked(getActiveCredentialMaterial).mockResolvedValue('fixture');
    vi.mocked(generateContent)
      .mockResolvedValueOnce({ status: 429, data: { error: { message: 'per-day fixture' } } })
      .mockResolvedValueOnce({ status: 200, data: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }] } })
      .mockResolvedValueOnce({ status: 400, data: { error: { message: 'Invalid API key' } } });
    const prepare = () => wiring.prepare(context('flow', 'flow_cleanup', { text: 'hi' }));
    const first = await prepare();
    const limited = await first.dispatch({ credentialId, signal });
    expect(limited).toMatchObject({ providerStatus: 429 });
    const retry = await first.retry({ providerStatus: 429, providerErrorClass: 'RATE_LIMITED', credentialId });
    await expect(retry.dispatch({ credentialId, signal })).resolves.toMatchObject({ status: 'SUCCEEDED' });
    const next = await prepare();
    await expect(next.dispatch({ credentialId, signal })).resolves.toMatchObject({ providerStatus: 400 });
    expect(observe.mock.calls).toEqual([['flow', 'throttled'], ['flow', 'invalid']]);
  });

  it('case 12 counts retry availability, not cancellation or the intentional second-empty cutoff', async () => {
    const record = vi.fn();
    const selectCredential = vi.fn(async () => credentialId);
    const wiring = createGatewayWiring({ selectCredential, headroom: { record },
      shadow: { compare() {}, observe() {} }, decisionRanker: null,
      resolveTextModels: async () => ['gemini-first', 'gemini-second'],
    });
    const enter = () => wiring.prepare(context('flow', 'flow_cleanup', { text: 'hi' }));
    const recovered = await enter();
    expect(await recovered.retry({ retryReason: 'empty_text', credentialId })).toBeTruthy();
    expect(await recovered.retry({ retryReason: 'empty_text', credentialId })).toBeNull();
    expect(record.mock.calls).toEqual([['flow', false]]);
    const exhausted = await enter();
    selectCredential.mockResolvedValueOnce(null);
    expect(await exhausted.retry({ providerStatus: 404, credentialId })).toBeNull();
    expect(record.mock.calls).toEqual([['flow', false], ['flow', true]]);
    const controller = new AbortController();
    const going = await wiring.prepare({ ...context('flow', 'flow_cleanup', { text: 'hi' }), signal: controller.signal });
    controller.abort();
    await going.retry({ providerStatus: 404, credentialId });
    expect(record).toHaveBeenCalledTimes(2);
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

  it('does not shorten a daily cooldown after another minute-limit signal', () => {
    markRateLimited(credentialId, 'fixture-model', { scope: 'day', now: 1000 });
    markRateLimited(credentialId, 'fixture-model', { scope: 'minute', now: 2000 });
    expect(isKeyCooling(credentialId, 'fixture-model', 70_000)).toBe(true);
    expect(isKeyCooling(credentialId, 'fixture-model', 601_001)).toBe(false);
  });

  it('gives a confirmed speech service failure one alternate key, not a replay of the old key', async () => {
    const second = '00000000-0000-4000-8000-000000000001';
    const wiring = createGatewayWiring({ selectCredential: async ({ excludeIds }) => excludeIds ? second : credentialId });
    const prepared = await wiring.prepareSpeak({
      user: { product: 'flow', email: 'user@test.com' }, profile: profiles.flow.flow_speak,
      input: { operation: 'flow_speak', model: 'tts_default', input: { text: 'one' } }, signal,
    });
    expect(await prepared.retry({ credentialId, providerStatus: 503 })).toMatchObject({ credentialId: second });
    expect(await prepared.retry({ credentialId: second, providerStatus: 503 })).toBeNull();
  });

  it('skips a model if all its credentials are cooling and keeps their other model usable', async () => {
    vi.mocked(getActiveCredentialMaterial).mockResolvedValue('fixture');
    vi.mocked(generateContent).mockResolvedValue({ status: 200, data: {
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
    } });
    markRateLimited(credentialId, 'model-one');
    const selectCredential = vi.fn(async ({ excludeIds }) => excludeIds?.includes(credentialId) ? null : credentialId);
    const wiring = createGatewayWiring({ selectCredential, resolveTextModels: async () => ['model-one', 'model-two'] });
    const prepared = await wiring.prepare(context('flow', 'flow_cleanup', { text: 'hi' }));
    await prepared.dispatch({ credentialId, signal });
    expect(generateContent.mock.lastCall[1]).toBe('model-two');
    expect(await wiring.prepare(context('flow', 'flow_cleanup', { text: 'hi' }))).not.toBeNull();
  });

  it('does not let a corrupt text assignment route to a speech provider model', async () => {
    vi.mocked(getActiveCredentialMaterial).mockResolvedValue('fixture');
    vi.mocked(generateContent).mockResolvedValue({ status: 200, data: {
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
    } });
    const wiring = createGatewayWiring({ selectCredential: async () => credentialId,
      getAssignedModel: async () => 'gemini-3.1-flash-tts-preview', resolveTextModels: async () => ['fixture-text'] });
    const prepared = await wiring.prepare(context('flow', 'flow_cleanup', { text: 'hi' }));
    await prepared.dispatch({ credentialId, signal });
    expect(generateContent.mock.lastCall[1]).toBe('fixture-text');
  });

  it('uses a compatible owner voice model but not a text assignment on the speech route', async () => {
    vi.mocked(getActiveCredentialMaterial).mockResolvedValue('fixture');
    vi.mocked(generateContent).mockResolvedValue({ status: 200, data: {
      candidates: [{ finishReason: 'STOP', content: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQI=' } }] } }],
    } });
    const assigned = vi.fn().mockResolvedValueOnce('gemini-fixture-tts').mockResolvedValueOnce('gemini-fixture-text');
    const wiring = createGatewayWiring({ selectCredential: async () => credentialId, getAssignedModel: assigned });
    const profile = profiles.flow.flow_speak;
    const req = { user: { product: 'flow', email: 'fixture@example.test' }, profile, signal,
      input: { operation: 'flow_speak', model: 'tts_default', input: { text: 'hi' } } };
    await (await wiring.prepareSpeak(req)).dispatch({ credentialId, signal });
    expect(generateContent.mock.lastCall[1]).toBe('gemini-fixture-tts');
    await (await wiring.prepareSpeak(req)).dispatch({ credentialId, signal });
    expect(generateContent.mock.lastCall[1]).toBe(profile.providerModels.tts_default);
  });

  it('allows one alternate credential for a known embedding throttle', async () => {
    const second = '00000000-0000-4000-8000-000000000001';
    const selectCredential = vi.fn(async ({ excludeIds }) => excludeIds ? second : credentialId);
    const wiring = createGatewayWiring({ selectCredential });
    const prepared = await wiring.prepareEmbed({
      user: { product: 'web', email: 'user@test.com' }, profile: profiles.web.web_embed,
      input: { operation: 'web_embed', model: 'embed_default', input: { texts: ['one'] } }, signal,
    });
    const info = { credentialId, providerStatus: 429, providerErrorClass: 'RATE_LIMITED' };
    expect(await prepared.retry(info)).toMatchObject({ credentialId: second, dispatch: prepared.dispatch });
    expect(await prepared.retry({ ...info, credentialId: second })).toBeNull();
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

  it('limits confirmed empty output to one alternate model without rotating keys on the same model', async () => {
    const selectCredential = vi.fn(async () => credentialId);
    const wiring = createGatewayWiring({ selectCredential,
      resolveTextModels: async () => ['model-one', 'model-two', 'model-three'] });
    const prepared = await wiring.prepareStream(context('web', 'web_chat', { text: 'hello' }));
    const retry = await prepared.retry({ credentialId, retryReason: 'empty_text' });
    expect(retry?.createDispatch).toBeTypeOf('function');
    expect(selectCredential.mock.calls).toEqual([[{ product: 'web' }], [{ product: 'web' }]]);
    expect(await prepared.retry({ credentialId, retryReason: 'empty_text' })).toBeNull();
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
    expect(quarantineKey).toHaveBeenCalledWith(credentialId, 'KEY_LEAKED', { operationId: expect.any(String) });
    // First 429 cools only the pair (key, model). The key stays usable for other models.
    const limited = await wiring.prepare(context('web', 'web_chat', { text: 'hello' }));
    await limited.retry({ providerStatus: 429, providerErrorClass: 'RATE_LIMITED', credentialId });
    expect(cooldownKey).not.toHaveBeenCalled();
    expect(isKeyCooling(credentialId, 'model-one')).toBe(true);
    expect(isKeyCooling(credentialId, 'model-two')).toBe(false);
    // The retry moved to model-two. A 429 there too means the key itself is out.
    await limited.retry({ providerStatus: 429, providerErrorClass: 'RATE_LIMITED', credentialId }).catch(() => {});
    expect(cooldownKey).toHaveBeenCalledWith(credentialId, undefined, { operationId: expect.any(String) });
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
