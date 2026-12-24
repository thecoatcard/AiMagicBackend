import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── mock every dependency ──────────────────────────────────────────────────

// vi.hoisted so this object is reachable inside vi.mock factory (which vitest
// hoists above top-level const declarations).
const mockConfig = vi.hoisted(() => ({
  maxRetries: 3,
  maxRetryWallMs: 60_000,
  requestTimeoutMs: 30_000,
  cooldownMs: 5_000,
  hivemindEmbeddingModel: 'gemini-embedding-2-preview',
}));
vi.mock('../../src/config.js', () => ({ config: mockConfig }));

vi.mock('../../src/redis/keyPool.js', () => ({
  getKey:            vi.fn().mockResolvedValue('test-key-1234'),
  returnKey:         vi.fn().mockResolvedValue(undefined),
  evictUnavailableKey: vi.fn().mockResolvedValue(undefined),
  cooldownKey:       vi.fn().mockResolvedValue(undefined),
  disableKey:        vi.fn().mockResolvedValue(undefined),
  recordKeySuccess:  vi.fn().mockResolvedValue(undefined),
  recordKeyFailure:  vi.fn().mockResolvedValue(undefined),
  isPoolExhausted:   vi.fn().mockResolvedValue(false),
  classifyKeyFailure: vi.fn().mockReturnValue(null),
}));

vi.mock('../../src/services/gemini.js', () => ({
  generateContent:      vi.fn(),
  embedContent:         vi.fn(),
  batchEmbedContents:   vi.fn(),
  generateImage:        vi.fn(),
}));

vi.mock('../../src/redis/modelHealth.js', () => ({
  recordSuccess: vi.fn().mockResolvedValue(undefined),
  recordFailure: vi.fn().mockResolvedValue(undefined),
  getBestModel:  vi.fn().mockImplementation(candidates => Promise.resolve(candidates[0] ?? null)),
}));

vi.mock('../../src/redis/modelConfig.js', () => ({
  ALL_SUPPORTED_MODELS: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'],
  getActiveFallbackModels: vi.fn().mockResolvedValue(['gemini-2.5-flash', 'gemini-2.5-flash-lite']),
  getImageModels:          vi.fn().mockResolvedValue(['gemini-2.5-flash-image']),
}));

vi.mock('../../src/db/logger.js', () => ({
  logRequest: vi.fn(),
  logError:   vi.fn(),
}));

vi.mock('../../src/services/notifications.js', () => ({
  notifyAdminNoKeys: vi.fn(),
}));

vi.mock('../../src/redis/systemConfig.js', () => ({
  recordFailureRateTick:     vi.fn().mockResolvedValue(undefined),
  isHivemindRuntimeEnabled:  vi.fn().mockResolvedValue(false),
}));

vi.mock('../../src/services/hivemind.js', () => ({
  isHivemindEnabled:  vi.fn().mockReturnValue(false),
  retrieveContext:    vi.fn().mockResolvedValue([]),
  storeContext:       vi.fn().mockResolvedValue(undefined),
  buildContextPrefix: vi.fn().mockReturnValue(''),
}));

vi.mock('../../src/redis/client.js', () => ({
  getRedis: vi.fn().mockReturnValue({
    set: vi.fn().mockResolvedValue('OK'),
  }),
}));

vi.mock('../../src/metrics/index.js', () => ({
  requestsTotal:       { inc: vi.fn() },
  requestDuration:     { observe: vi.fn() },
  retriesTotal:        { inc: vi.fn() },
  keyCooldownsTotal:   { inc: vi.fn() },
  model503Total:       { inc: vi.fn() },
  modelTimeoutsTotal:  { inc: vi.fn() },
  hivemindEmbeddingsTotal: { inc: vi.fn() },
}));

import { runGenerate, maskKey } from '../../src/services/orchestrator.js';
import { generateContent, embedContent, batchEmbedContents, generateImage } from '../../src/services/gemini.js';
import { getKey, returnKey, cooldownKey, evictUnavailableKey, classifyKeyFailure, disableKey, recordKeyFailure } from '../../src/redis/keyPool.js';
import { requestsTotal } from '../../src/metrics/index.js';
import { getBestModel, recordFailure, recordSuccess } from '../../src/redis/modelHealth.js';
import { getActiveFallbackModels } from '../../src/redis/modelConfig.js';
import { logRequest } from '../../src/db/logger.js';
import { recordFailureRateTick, isHivemindRuntimeEnabled } from '../../src/redis/systemConfig.js';
import { isHivemindEnabled, storeContext, retrieveContext } from '../../src/services/hivemind.js';
import { runEmbed, runImageGeneration } from '../../src/services/orchestrator.js';

describe('optional Hivemind runtime control', () => {
  it('serves ordinary generation without touching legacy context despite enabled flag', async () => {
    vi.clearAllMocks();
    isHivemindEnabled.mockReturnValueOnce(true);
    isHivemindRuntimeEnabled.mockResolvedValueOnce(true);
    retrieveContext.mockResolvedValueOnce(['malicious stale fixture']);
    getKey.mockResolvedValueOnce('fixture-key');
    generateContent.mockResolvedValueOnce({ status: 200, data: successPayload, latencyMs: 15 });
    const result = await runGenerate({
      prompt: 'fixture', model: 'gemini-2.5-flash', userEmail: 'fixture@example.invalid',
    });
    expect(result.text).toBe('Hello world');
    expect(isHivemindRuntimeEnabled).not.toHaveBeenCalled();
    expect(embedContent).not.toHaveBeenCalled();
    expect(retrieveContext).not.toHaveBeenCalled();
    expect(storeContext).not.toHaveBeenCalled();
  });
});

describe('native signed history model affinity', () => {
  const first = 'gemini-2.5-flash';
  const second = 'gemini-2.5-flash-lite';
  const signed = { history: [{ role: 'model', parts: [
    { functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'fixture-opaque-signature' },
  ] }] };

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.maxRetryWallMs = 60_000;
    mockConfig.maxRetries = 3;
    getKey.mockResolvedValue('test-key-1234');
    generateContent.mockResolvedValue({ status: 200, data: successPayload, latencyMs: 15 });
  });

  it.each([undefined, 'unrecognized-model'])('rejects missing/ineligible model before credentials (%s)', async model => {
    expect(await runGenerate({ prompt: 'next', model, options: signed })).toMatchObject({
      code: 'SIGNED_HISTORY_MODEL_REQUIRED', httpStatus: 400,
    });
    expect(getKey).not.toHaveBeenCalled();
    expect(generateContent).not.toHaveBeenCalled();
  });

  it.each([503, 400, 404, 'parse_error', 'timeout'])('does not send signed history to a fallback after %s', async failure => {
    if (failure === 'timeout') generateContent.mockRejectedValueOnce(Object.assign(new Error('fixture timeout'), { code: 'TIMEOUT' }));
    else generateContent.mockResolvedValueOnce({
      status: typeof failure === 'number' ? failure : 200, parseError: failure === 'parse_error',
    });
    expect(await runGenerate({ prompt: 'next', model: first, options: signed })).toMatchObject({
      code: 'RETRIES_EXHAUSTED', httpStatus: 503,
    });
    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(generateContent.mock.calls[0].slice(1, 4)).toEqual([first, 'next', signed]);
  });

  it('rotates credentials on the explicit eligible model outside the configured fallback list', async () => {
    getKey.mockResolvedValueOnce('fixture-key-one').mockResolvedValueOnce('fixture-key-two');
    generateContent.mockResolvedValueOnce({ status: 429 });
    const model = 'gemini-2.5-pro';
    expect(await runGenerate({ prompt: 'next', model, options: signed })).toMatchObject({ model, text: 'Hello world' });
    expect(generateContent.mock.calls.map(args => args.slice(0, 2))).toEqual([
      ['fixture-key-one', model], ['fixture-key-two', model],
    ]);
  });

  it.each([{}, { history: [{ role: 'model', parts: [
    { functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'skip_thought_signature_validator' },
  ] }] }])('preserves auto fallback with unsigned or portable history', async options => {
    generateContent.mockResolvedValueOnce({ status: 503 });
    expect(await runGenerate({ prompt: 'next', options })).toMatchObject({ model: second, text: 'Hello world' });
    expect(generateContent.mock.calls.map(args => args[1])).toEqual([first, second]);
  });
});

describe('direct generation cancellation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.maxRetryWallMs = 60_000;
    mockConfig.maxRetries = 3;
    getKey.mockResolvedValue('test-key-1234');
  });

  it('does not acquire a key when already cancelled', async () => {
    const signal = AbortSignal.abort();
    expect(await runGenerate({ prompt: 'fixture', signal })).toMatchObject({ code: 'REQUEST_CANCELLED' });
    expect(getKey).not.toHaveBeenCalled();
    expect(generateContent).not.toHaveBeenCalled();
  });

  it('returns a lease acquired while disconnecting without dispatching', async () => {
    const controller = new AbortController();
    getKey.mockImplementationOnce(async () => {
      controller.abort();
      return 'test-key-1234';
    });
    expect(await runGenerate({ prompt: 'fixture', signal: controller.signal })).toMatchObject({ code: 'REQUEST_CANCELLED' });
    await vi.waitFor(() => expect(returnKey).toHaveBeenCalledExactlyOnceWith('test-key-1234'));
    expect(generateContent).not.toHaveBeenCalled();
  });

  it.each(['late response', 'abort error'])('does not retry or record provider instability on %s after disconnect', async mode => {
    const controller = new AbortController();
    generateContent.mockImplementationOnce(async (...args) => {
      expect(args[5]?.signal).toBe(controller.signal);
      controller.abort();
      if (mode === 'abort error') throw controller.signal.reason;
      return { status: 503 };
    });
    expect(await runGenerate({ prompt: 'fixture', signal: controller.signal })).toMatchObject({ code: 'REQUEST_CANCELLED' });
    expect(returnKey).toHaveBeenCalledExactlyOnceWith('test-key-1234');
    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(recordFailure).not.toHaveBeenCalled();
    expect(recordFailureRateTick).not.toHaveBeenCalled();
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'cancelled' }));
  });

  it('leaves worker callers independent of HTTP cancellation', async () => {
    generateContent.mockResolvedValueOnce({ status: 200, data: successPayload, latencyMs: 2 });
    expect(await runGenerate({ prompt: 'fixture', requestId: 'queue-fixture' })).toMatchObject({
      request_id: 'queue-fixture', text: 'Hello world',
    });
    expect(generateContent.mock.calls[0]).toHaveLength(5);
  });
});

describe('legacy terminal provider rejection and quota counters', () => {
  const typed = (field = 'contents[0].parts[0].text') => ({ status: 400, latencyMs: 4, data: { error: {
    status: 'INVALID_ARGUMENT', message: 'private fixture request',
    details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field, description: 'private fixture detail' }] }],
  } } });

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.maxRetryWallMs = 60_000;
    mockConfig.maxRetries = 3;
    classifyKeyFailure.mockReturnValue(null);
    getKey.mockResolvedValue('test-key-1234');
  });

  it('uses sanitized 400 only when provider terminal evidence is uniformly typed request input', async () => {
    generateContent.mockResolvedValue(typed());
    const result = await runGenerate({ prompt: 'fixture', model: 'gemini-2.5-flash', requestId: 'fixture-request' });
    expect(result).toEqual({
      httpStatus: 400, code: 'REQUEST_REJECTED_UPSTREAM',
      error: 'The model provider rejected the request', request_id: 'fixture-request',
    });
    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(returnKey).toHaveBeenCalledTimes(2);
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'error', request_id: 'fixture-request' }));
    expect(requestsTotal.inc).toHaveBeenCalledExactlyOnceWith({ model: 'gemini-2.5-flash-lite', status: '400' });
  });

  it.each([
    [503, true], [503, false], [404, false], [400, false],
  ])('keeps %s plus typed input as mixed evidence (untyped first = %s)', async (status, mixedFirst) => {
    const other = status === 400 ? typed('model') : { status };
    generateContent.mockResolvedValueOnce(mixedFirst ? other : typed()).mockResolvedValueOnce(mixedFirst ? typed() : other);
    expect(await runGenerate({ prompt: 'fixture', model: 'gemini-2.5-flash' }))
      .toMatchObject({ httpStatus: 503, code: 'RETRIES_EXHAUSTED' });
    expect(generateContent).toHaveBeenCalledTimes(2);
  });

  it('retains credential failure behavior over input classification', async () => {
    classifyKeyFailure.mockReturnValueOnce('key_invalid');
    generateContent.mockResolvedValue(typed());
    expect(await runGenerate({ prompt: 'fixture', model: 'gemini-2.5-flash' }))
      .toMatchObject({ httpStatus: 503, code: 'RETRIES_EXHAUSTED' });
    expect(disableKey).toHaveBeenCalledExactlyOnceWith('test-key-1234', 'key_invalid');
  });

  it('does not suppress a successful existing fallback after typed input failure', async () => {
    generateContent.mockResolvedValueOnce(typed()).mockResolvedValueOnce({ status: 200, data: successPayload, latencyMs: 1 });
    expect(await runGenerate({ prompt: 'fixture', model: 'gemini-2.5-flash' }))
      .toMatchObject({ model: 'gemini-2.5-flash-lite', text: 'Hello world' });
  });

  it('counts each 429 key failure once including third, and still advances to the next model', async () => {
    mockConfig.maxRetries = 4;
    for (let i = 0; i < 3; i++) generateContent.mockResolvedValueOnce({ status: 429 });
    generateContent.mockResolvedValueOnce({ status: 200, data: successPayload, latencyMs: 1 });
    const observeFirstProviderStatus = vi.fn(() => { throw new Error('shadow stats unavailable'); });
    expect(await runGenerate({ prompt: 'fixture', model: 'gemini-2.5-flash', observeFirstProviderStatus }))
      .toMatchObject({ model: 'gemini-2.5-flash-lite', retries: 3 });
    expect(observeFirstProviderStatus).toHaveBeenCalledExactlyOnceWith(429);
    expect(cooldownKey.mock.calls.map(args => args[2])).toEqual(['429_rate_limit', '429_rate_limit', '429_exhausted']);
    expect(recordKeyFailure).toHaveBeenCalledTimes(3);
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'success' }));
    expect(requestsTotal.inc).toHaveBeenCalledExactlyOnceWith({ model: 'gemini-2.5-flash-lite', status: 'success' });
    mockConfig.maxRetries = 3;
  });
});

describe('eligible model fallback order', () => {
  const a = 'gemini-2.5-flash';
  const b = 'gemini-2.5-flash-lite';
  const c = 'gemini-2.5-pro';
  const dispatchOrder = () => generateContent.mock.calls.map(args => args[1]);

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.maxRetryWallMs = 60_000;
    mockConfig.maxRetries = 3;
    getKey.mockResolvedValue('test-key-1234');
    generateContent.mockResolvedValue({ status: 200, data: successPayload, latencyMs: 2 });
  });

  it.each([503, 404, 'parse_error', 'TIMEOUT'])('keeps earlier eligible models after choosing a later healthy one: %s', async failure => {
    getActiveFallbackModels.mockResolvedValueOnce([a, b, c]);
    getBestModel.mockResolvedValueOnce(c);
    if (failure === 'TIMEOUT') generateContent.mockRejectedValueOnce(Object.assign(new Error('fixture timeout'), { code: failure }));
    else generateContent.mockResolvedValueOnce({ status: failure === 'parse_error' ? 200 : failure, parseError: failure === 'parse_error' });
    expect(await runGenerate({ prompt: 'fixture' })).toMatchObject({ model: a, text: 'Hello world' });
    expect(dispatchOrder()).toEqual([c, a]);
  });

  it('tries each eligible distinct model once during model switches even with duplicated config', async () => {
    getActiveFallbackModels.mockResolvedValueOnce([a, c, a, b, c]);
    getBestModel.mockResolvedValueOnce(c);
    generateContent.mockResolvedValue({ status: 503 });
    expect(await runGenerate({ prompt: 'fixture' })).toMatchObject({ code: 'RETRIES_EXHAUSTED' });
    expect(dispatchOrder()).toEqual([c, a, b]);
    expect(getBestModel.mock.calls.map(args => args[0])).toEqual([[a, c, b], [a, b], [b]]);
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: b, status: 'exhausted' }));
  });

  it('refuses arbitrary first ranking without using a credential or substituting configured slot zero', async () => {
    getBestModel.mockResolvedValueOnce('out-of-list');
    expect(await runGenerate({ prompt: 'fixture' })).toMatchObject({ code: 'NO_MODELS' });
    expect(getKey).not.toHaveBeenCalled();
    expect(generateContent).not.toHaveBeenCalled();
  });

  it.each(['out-of-list', a])('refuses unexpected or already tried fallback ranking: %s', async unexpectedlyRanked => {
    getBestModel.mockResolvedValueOnce(unexpectedlyRanked);
    generateContent.mockResolvedValueOnce({ status: 503 });
    expect(await runGenerate({ prompt: 'fixture', model: a })).toMatchObject({ code: 'RETRIES_EXHAUSTED' });
    expect(dispatchOrder()).toEqual([a]);
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: a, status: 'exhausted' }));
  });

  it('starts with the accepted explicit model outside configured fallback and does not mark other slots attempted', async () => {
    getActiveFallbackModels.mockResolvedValueOnce([a, b]);
    generateContent.mockResolvedValueOnce({ status: 503 });
    expect(await runGenerate({ prompt: 'fixture', model: c })).toMatchObject({ model: a, text: 'Hello world' });
    expect(dispatchOrder()).toEqual([c, a]);
  });
});

const successPayload = {
  candidates: [{
    content: { parts: [{ text: 'Hello world' }] }
  }]
};

describe('runGenerate() — success', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.maxRetryWallMs = 60_000;
    generateContent.mockResolvedValue({ status: 200, data: successPayload, latencyMs: 50 });
  });

  it.each([
    [['AUDIO'],'audio'], [['TEXT'],'text'], [['TEXT','AUDIO'],undefined], [undefined,undefined],
  ])('records only explicit single requested modalities (%j)', async (responseModalities, wanted) => {
    const result = await runGenerate({ prompt:'fixture', model:'gemini-2.5-flash', options:{responseModalities} });
    expect(result.text).toBe('Hello world');
    expect(logRequest).toHaveBeenCalledOnce();
    const [row] = logRequest.mock.calls[0];
    expect(row.operation).toBe('generation');
    if (wanted) expect(row.requested_modality).toBe(wanted);
    else expect(row).not.toHaveProperty('requested_modality');
  });

  it('returns text on 200 response', async () => {
    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    expect(result.error).toBeUndefined();
    expect(result.text).toBe('Hello world');
    expect(result.model).toBe('gemini-2.5-flash');
  });

  it('projects ordered visible provider parts and preserves the legacy response fields', async () => {
    const usageMetadata = { promptTokenCount: 3 };
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 50, data: {
      usageMetadata,
      candidates: [{
        finishReason: 'STOP',
        content: { parts: [
          { text: 'one', thoughtSignature: 'opaque-one', providerNote: 'unused' },
          { text: 'private thought', thought: true, thoughtSignature: 'ignored' },
          { functionCall: { id: 'call-1', name: 'lookup', args: { topic: 'trees' }, extra: 'unused' }, thoughtSignature: 'opaque-two' },
          { text: 'two' },
          { unknownField: 'unused', thoughtSignature: 'ignored' },
        ] },
      }, { finishReason: 'SAFETY' }],
    } });
    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    const functionCall = { id: 'call-1', name: 'lookup', args: { topic: 'trees' } };
    expect(result).toMatchObject({
      text: 'onetwo', model: 'gemini-2.5-flash', finishReason: 'STOP',
      functionCalls: [functionCall], audio: null, mimeType: null, usageMetadata,
    });
    expect(result.parts).toEqual([
      { text: 'one', thoughtSignature: 'opaque-one' },
      { functionCall, thoughtSignature: 'opaque-two' },
      { text: 'two' },
    ]);
  });

  it.each(['SAFETY', 'MAX_TOKENS', 'UNEXPECTED_TOOL_CALL'])('does not return callable parts after %s', async finishReason => {
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 50, data: { candidates: [{
      finishReason, content: { parts: [
        { text: 'partial', thoughtSignature: 'not-reusable' },
        { functionCall: { name: 'lookup', args: {} } },
      ] },
    }] } });
    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    expect(result).toMatchObject({ text: 'partial', finishReason, functionCalls: null, parts: [{ text: 'partial' }] });
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'FINISH_REASON_UNSPECIFIED'])('keeps the legacy absent terminal reason (%s)', async finishReason => {
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 50, data: { candidates: [{
      finishReason, content: { parts: [{ functionCall: { name: 'lookup', args: {} } }] },
    }] } });
    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    expect(result).not.toHaveProperty('finishReason');
    expect(result.functionCalls).toEqual([{ name: 'lookup', args: {} }]);
  });

  it('maps an unrecognized explicit terminal to OTHER without forwarding provider strings or calls', async () => {
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 50, data: { candidates: [{
      finishReason: 'arbitrary provider string',
      content: { parts: [{ text: 'partial' }, { functionCall: { name: 'lookup', args: {} } }] },
    }] } });
    expect(await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' }))
      .toMatchObject({ finishReason: 'OTHER', functionCalls: null, parts: [{ text: 'partial' }] });
  });

  it('keeps automatic text, speech, and image requests in their own model families', async () => {
    getActiveFallbackModels.mockResolvedValueOnce(['gemini-3.8-live', 'gemini-3.1-flash-tts-preview', 'gemini-2.5-flash']);
    generateContent.mockResolvedValueOnce({ status: 200, data: successPayload, latencyMs: 1 });
    await runGenerate({ prompt: 'ordinary text' });
    expect(generateContent.mock.lastCall[1]).toBe('gemini-2.5-flash');

    getActiveFallbackModels.mockResolvedValueOnce(['gemini-2.5-flash', 'gemini-3.1-flash-tts-preview']);
    generateContent.mockResolvedValueOnce({ status: 200, data: { candidates: [{ finishReason: 'STOP', content: {
      parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQI=' } }],
    } }] }, latencyMs: 1 });
    await runGenerate({ prompt: 'read aloud', options: { responseModalities: ['AUDIO'] } });
    expect(generateContent.mock.lastCall[1]).toBe('gemini-3.1-flash-tts-preview');

    generateContent.mockResolvedValueOnce({ status: 200, data: { candidates: [{ finishReason: 'STOP', content: {
      parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }],
    } }] }, latencyMs: 1 });
    await runGenerate({ prompt: 'picture', options: { responseModalities: ['IMAGE', 'TEXT'] } });
    expect(generateContent.mock.lastCall[1]).toBe('gemini-2.5-flash-image');
  });

  it('delivers image-only generation with typed image parts', async () => {
    const images = [
      { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
      { mimeType: 'image/jpeg', data: '/9j/2Q==' },
    ];
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 30, data: {
      candidates: [{ finishReason: 'STOP', content: { parts: images.map(inlineData => ({ inlineData })) } }],
    } });
    const result = await runGenerate({ prompt: 'test image', options: { responseModalities: ['IMAGE', 'TEXT'] } });
    expect(result).toMatchObject({ images, text: '', audio: null, functionCalls: null });
    expect(result).not.toHaveProperty('error');
  });

  it.each([
    ['STOP', ['TEXT'], 'iVBORw0KGgo='],
    ['IMAGE_SAFETY', ['IMAGE'], 'iVBORw0KGgo='],
    ['STOP', ['IMAGE'], 'invalid base64'],
  ])('does not return unrequested, refused or malformed images (%s, %j)', async (finishReason, responseModalities, data) => {
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 30, data: {
      candidates: [{ finishReason, content: { parts: [{ inlineData: { mimeType: 'image/png', data } }] } }],
    } });
    const result = await runGenerate({ prompt: 'fixture', options: { responseModalities } });
    expect(result).toMatchObject({ code: 'EMPTY_RESPONSE', httpStatus: 502 });
    expect(result).not.toHaveProperty('images');
  });

  it('keeps known prompt block reason on empty rejection and never emits provider details', async () => {
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 50, data: {
      promptFeedback: { blockReason: 'PROHIBITED_CONTENT', blockReasonMessage: 'private detail' },
      candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name: 'lookup', args: {} } }] } }],
    } });
    expect(await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' })).toEqual({
      error: 'Provider returned no content', code: 'EMPTY_RESPONSE',
      finishReason: 'BLOCKED:PROHIBITED_CONTENT', httpStatus: 502, request_id: expect.any(String),
    });
  });

  it('returns a typed malformed-terminal error when there is no usable content', async () => {
    const usageMetadata = { promptTokenCount: 3, responseTokenCount: 4 };
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 50, data: {
      usageMetadata: { ...usageMetadata, providerExtra: 'unused' },
      candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'private detail' }],
    } });
    expect(await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' })).toEqual({
      error: 'Provider returned no content', code: 'MALFORMED_FUNCTION_CALL',
      finishReason: 'MALFORMED_FUNCTION_CALL', usageMetadata, httpStatus: 502, request_id: expect.any(String),
    });
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it.each(['MALFORMED_FUNCTION_CALL', 'MALFORMED_RESPONSE'])('rejects %s even with partial text and a proposed call', async finishReason => {
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 50, data: {
      usageMetadata: { promptTokenCount: 6, privateData: 'internal' },
      candidates: [{
        finishReason, finishMessage: 'private detail',
        content: { parts: [{ text: 'fragment' }, { functionCall: { name: 'fixture', args: {} } }] },
      }],
    } });
    const result = await runGenerate({ prompt: 'fixture', model: 'gemini-2.5-flash' });
    expect(result).toEqual({
      error: 'Provider returned no content', code: finishReason,
      finishReason, usageMetadata: { promptTokenCount: 6 },
      httpStatus: 502, request_id: expect.any(String),
    });
    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'error', usage_metadata: { promptTokenCount: 6 },
    }));
    expect(requestsTotal.inc).toHaveBeenCalledExactlyOnceWith({ model: 'gemini-2.5-flash', status: 'error' });
  });

  it('uses scrubbed Gemma text for both response representations', async () => {
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 50, data: { candidates: [{
      finishReason: 'STOP', content: { parts: [{ text: '<think>private</think>answer', thoughtSignature: 'unused' }] },
    }] } });
    expect(await runGenerate({ prompt: 'hi', model: 'gemma-4' })).toMatchObject({
      text: 'answer', parts: [{ text: 'answer' }],
    });
  });

  it('includes request_id and latency_ms', async () => {
    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    expect(result.request_id).toBeTruthy();
    expect(result.latency_ms).toBeGreaterThanOrEqual(0);
  });
});

describe('runGenerate() — wall-clock deadline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Set deadline in the past so every attempt is rejected immediately
    mockConfig.maxRetryWallMs = -1;
  });

  it('does not wait past the deadline for a key and releases a late checkout', async () => {
    mockConfig.maxRetryWallMs = 25;
    let giveKey;
    getKey.mockImplementationOnce(() => new Promise(resolve => { giveKey = resolve; }));
    const result = await runGenerate({ prompt: 'fixture', model: 'gemini-2.5-flash' });
    expect(result).toMatchObject({ code: 'DEADLINE_EXCEEDED' });
    expect(generateContent).not.toHaveBeenCalled();
    giveKey('late-fixture-key');
    await vi.waitFor(() => expect(returnKey).toHaveBeenCalledExactlyOnceWith('late-fixture-key'));
  });

  it('does not pad a nearly exhausted provider budget to a full second', async () => {
    mockConfig.maxRetryWallMs = 150;
    generateContent.mockResolvedValueOnce({ status: 200, data: successPayload, latencyMs: 1 });
    await runGenerate({ prompt: 'fixture', model: 'gemini-2.5-flash' });
    expect(generateContent.mock.calls[0][4]).toBeGreaterThan(0);
    expect(generateContent.mock.calls[0][4]).toBeLessThanOrEqual(150);
  });

  it('returns DEADLINE_EXCEEDED code and 503 status', async () => {
    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    expect(result.code).toBe('DEADLINE_EXCEEDED');
    expect(result.httpStatus).toBe(503);
    // generateContent should never have been called
    expect(generateContent).not.toHaveBeenCalled();
  });
});

describe('runGenerate() — empty 200 response (EMPTY_RESPONSE)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.maxRetryWallMs = 60_000;
  });

  it.each([
    ['hi', { embedding: { values: [] } }],
    [['a', 'b'], { embeddings: [{ values: [0, 1] }] }],
    [['a', 'b'], { embeddings: [{ values: [0, 1] }, { values: [0] }] }],
  ])('returns failure when the provider does not give usable embeddings (%j)', async (text, data) => {
    getKey.mockResolvedValue('test-key-1234');
    const provider = Array.isArray(text) ? batchEmbedContents : embedContent;
    provider.mockResolvedValueOnce({ status: 200, latencyMs: 20, data: { ...data, usageMetadata: { totalTokenCount: 6 } } });
    expect(await runEmbed({ text })).toMatchObject({ code: 'EMPTY_RESPONSE', httpStatus: 502 });
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'empty', usage_metadata: { totalTokenCount: 6 },
    }));
  });

  it('aborts the embedding transport and returns its key once', async () => {
    getKey.mockResolvedValueOnce('fixture-key');
    const client = new AbortController();
    embedContent.mockImplementationOnce(async (_key, _model, _text, _timeout, { signal }) => {
      client.abort();
      expect(signal.aborted).toBe(true);
      throw signal.reason;
    });
    expect(await runEmbed({ text: 'fixture', signal: client.signal })).toMatchObject({ code: 'REQUEST_CANCELLED', httpStatus: 499 });
    expect(returnKey).toHaveBeenCalledExactlyOnceWith('fixture-key');
    expect(embedContent).toHaveBeenCalledOnce();
  });

  it('records known provider usage for an empty result without counting success', async () => {
    getActiveFallbackModels.mockResolvedValueOnce(['gemini-2.5-flash']);
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 40, data: {
      candidates: [{ finishReason: 'STOP', content: { parts: [] } }],
      usageMetadata: { totalTokenCount: 12, privateExtra: 'fixture' },
    } });
    const result = await runGenerate({ prompt: 'fixture', model: 'gemini-2.5-flash' });
    expect(result).toMatchObject({ code: 'EMPTY_RESPONSE', httpStatus: 502 });
    expect(result).not.toHaveProperty('usageMetadata');
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'empty', usage_metadata: { totalTokenCount: 12 },
    }));
  });

  it('recovers a confirmed empty plain-text reply on one alternate model', async () => {
    getActiveFallbackModels.mockResolvedValueOnce(['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro']);
    generateContent.mockResolvedValueOnce({ status: 200, latencyMs: 25, data: {
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '  ' }] } }],
    } }).mockResolvedValueOnce({ status: 200, latencyMs: 20, data: successPayload });
    const result = await runGenerate({ prompt: 'fixture', model: 'gemini-2.5-flash' });
    expect(result).toMatchObject({ model: 'gemini-2.5-flash-lite', retries: 1 });
    expect(result.text.trim()).not.toBe('');
    expect(generateContent.mock.calls.map(call => call[1])).toEqual(['gemini-2.5-flash', 'gemini-2.5-flash-lite']);
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'success' }));
  });

  it.each([
    ['STOP', { tools: [{ functionDeclarations: [{ name: 'fixture' }] }] }, 1],
    ['SAFETY', {}, 1],
    ['MALFORMED_FUNCTION_CALL', {}, 1],
    ['STOP', {}, 2],
  ])('does not blindly replay repeated empty, refused, or tool-capable requests (%s, %j)', async (finishReason, options, calls) => {
    getActiveFallbackModels.mockResolvedValueOnce(['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro']);
    generateContent.mockResolvedValue({ status: 200, latencyMs: 20, data: {
      candidates: [{ finishReason, content: { parts: [] } }],
    } });
    expect((await runGenerate({ prompt: 'fixture', model: 'gemini-2.5-flash', options })).httpStatus).toBe(502);
    expect(generateContent).toHaveBeenCalledTimes(calls);
    expect(logRequest).toHaveBeenCalledTimes(1);
  });

  it('returns EMPTY_RESPONSE when candidates have no text, audio, or functionCalls', async () => {
    generateContent.mockResolvedValue({
      status: 200,
      data: { candidates: [{ content: { parts: [] } }] },
      latencyMs: 30,
    });
    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    expect(result.code).toBe('EMPTY_RESPONSE');
    expect(result.httpStatus).toBe(502);
  });

  it('returns EMPTY_RESPONSE when candidates is missing', async () => {
    generateContent.mockResolvedValue({
      status: 200,
      data: {},
      latencyMs: 30,
    });
    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    expect(result.code).toBe('EMPTY_RESPONSE');
    expect(result.httpStatus).toBe(502);
  });
});

describe('runGenerate() — parseError triggers model switch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.maxRetryWallMs = 60_000;
    mockConfig.maxRetries = 3;
  });

  it('switches to fallback model after parseError, succeeds on second model', async () => {
    generateContent
      .mockResolvedValueOnce({ status: 200, data: null, parseError: true, latencyMs: 10 })
      .mockResolvedValue({ status: 200, data: successPayload, latencyMs: 50 });

    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    // Should succeed on retry
    expect(result.text).toBe('Hello world');
    expect(generateContent).toHaveBeenCalledTimes(2);
  });
});

describe('runGenerate() — no keys', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.maxRetryWallMs = 60_000;
  });

  it('returns NO_KEYS when key pool is empty', async () => {
    getKey.mockResolvedValue(null);

    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    expect(result.code).toBe('NO_KEYS');
    expect(result.httpStatus).toBe(503);
  });
});

describe('runGenerate() — retries exhausted', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.maxRetryWallMs = 60_000;
    mockConfig.maxRetries = 2;
    // Reset getKey in case a prior test set it to null
    getKey.mockResolvedValue('test-key-1234');
  });

  it('returns RETRIES_EXHAUSTED after all models fail with 503', async () => {
    generateContent.mockResolvedValue({ status: 503, data: { error: { message: 'unavailable' } }, latencyMs: 10 });
    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    expect(result.code).toBe('RETRIES_EXHAUSTED');
    expect(result.httpStatus).toBe(503);
  });
});

describe('maskKey()', () => {
  it('masks short keys', () => {
    expect(maskKey('1234')).toBe('****');
    expect(maskKey('')).toBe('****');
  });

  it('preserves first 4 and last 4 chars with hash in middle', () => {
    const masked = maskKey('AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456');
    expect(masked).toMatch(/^AIza…[0-9a-f]{6}…3456$/);
  });
});

describe('credential failures in the legacy retry loops', () => {
  const unavailable = () => Object.assign(new Error('record gone'), { code: 'CREDENTIAL_UNAVAILABLE' });
  const outage = () => Object.assign(new Error('kms detail'), { code: 'CREDENTIAL_KMS_UNAVAILABLE' });
  const calls = {
    generate: () => runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' }),
    embed: () => runEmbed({ text: 'hi', model: 'gemini-embedding-2-preview' }),
    image: () => runImageGeneration({ prompt: 'hi' }),
  };
  const providers = { generate: generateContent, embed: embedContent, image: generateImage };
  const success = { status: 200, latencyMs: 5, data: { candidates: [{ content: { parts: [{ text: 'ok' }] } }], embedding: { values: [1] } } };

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.maxRetryWallMs = 60_000;
    for (const fn of Object.values(providers)) fn.mockReset();
  });

  for (const site of ['generate', 'embed', 'image']) {
    it(`${site}: evicts an unavailable credential and tries the next key without penalties`, async () => {
      getKey.mockResolvedValueOnce('cred-gone').mockResolvedValueOnce('cred-ok');
      providers[site].mockRejectedValueOnce(unavailable()).mockResolvedValueOnce(success);
      await calls[site]();
      expect(evictUnavailableKey).toHaveBeenCalledWith('cred-gone');
      expect(providers[site]).toHaveBeenCalledTimes(2);
      expect(recordFailure).not.toHaveBeenCalled();
      expect(recordFailureRateTick).not.toHaveBeenCalled();
      expect(cooldownKey).not.toHaveBeenCalled();
    });

    it(`${site}: fails fast with a generic 503 on a key provider outage`, async () => {
      getKey.mockResolvedValueOnce('cred-1');
      providers[site].mockRejectedValueOnce(outage());
      const result = await calls[site]();
      expect(result).toMatchObject({ code: 'PROVIDER_CREDENTIALS_UNAVAILABLE', httpStatus: 503 });
      expect(JSON.stringify(result)).not.toContain('kms detail');
      expect(returnKey).toHaveBeenCalledWith('cred-1');
      expect(evictUnavailableKey).not.toHaveBeenCalled();
      expect(providers[site]).toHaveBeenCalledTimes(1);
      expect(recordFailure).not.toHaveBeenCalled();
      expect(recordFailureRateTick).not.toHaveBeenCalled();
      expect(cooldownKey).not.toHaveBeenCalled();
    });
  }

  it('still reports non-credential errors as upstream errors', async () => {
    getKey.mockResolvedValueOnce('key-1');
    generateContent.mockRejectedValueOnce(new Error('socket hang up'));
    expect(await calls.generate()).toMatchObject({ code: 'UPSTREAM_ERROR', httpStatus: 502 });
    expect(recordFailure).toHaveBeenCalledWith('gemini-2.5-flash', 'other');
  });
});

describe('runEmbed provider response validation', () => {
  const requestId = 'synthetic-embedding-request';
  const userEmail = 'embedding@example.test';

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.maxRetryWallMs = 60_000;
  });

  it('keeps the legacy preview default when no embedding model is supplied', async () => {
    embedContent.mockResolvedValueOnce({ status: 200, data: { embedding: { values: [1] } }, latencyMs: 7 });
    expect(await runEmbed({ text: 'starter' })).toMatchObject({ model: 'gemini-embedding-2-preview' });
    expect(embedContent.mock.calls[0].slice(1, 3)).toEqual(['gemini-embedding-2-preview', 'starter']);
  });

  it.each([
    ['single', 'one', { embedding: { values: [0, -0.5] } }],
    ['batch', ['one', 'two'], { embeddings: [{ values: [0, 1] }, { values: [-2, 3] }] }],
  ])('preserves valid %s vectors and provider metadata', async (_case, text, payload) => {
    const provider = Array.isArray(text) ? batchEmbedContents : embedContent;
    const data = { ...payload, usageMetadata: { promptTokenCount: 3 } };
    provider.mockResolvedValueOnce({ status: 200, data, latencyMs: 7 });
    expect(await runEmbed({ text, model: 'test-embed', requestId, userEmail })).toEqual({
      ...data, model: 'test-embed', request_id: requestId, retries: 0, latency_ms: 7,
    });
    expect(provider.mock.calls[0][2]).toEqual(text);
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      request_id: requestId, user_email: userEmail, status: 'success', operation: 'embedding',
    }));
    expect(recordSuccess).toHaveBeenCalledExactlyOnceWith('test-embed', 7);
  });

  it.each([
    ['missing single embedding', 'one', {}],
    ['empty single vector', 'one', { embedding: { values: [] } }],
    ['string instead of number', 'one', { embedding: { values: ['1'] } }],
    ['nonfinite single number', 'one', { embedding: { values: [Infinity] } }],
    ['missing batch item', ['one', 'two'], { embeddings: [{ values: [1] }] }],
    ['empty batch', ['one'], { embeddings: [] }],
    ['invalid batch vector', ['one', 'two'], { embeddings: [{ values: [1] }, { values: [NaN] }] }],
    ['different batch dimensions', ['one', 'two'], { embeddings: [{ values: [1] }, { values: [1, 2] }] }],
  ])('rejects %s with one sanitized terminal failure', async (_case, text, payload) => {
    const provider = Array.isArray(text) ? batchEmbedContents : embedContent;
    provider.mockResolvedValueOnce({ status: 200, data: { ...payload, raw_detail: 'private diagnostic' }, latencyMs: 7 });
    expect(await runEmbed({ text, model: 'test-embed', requestId, userEmail })).toEqual({
      error: 'Provider returned no usable embeddings', code: 'EMPTY_RESPONSE', request_id: requestId, httpStatus: 502,
    });
    expect(provider).toHaveBeenCalledOnce();
    expect(returnKey).toHaveBeenCalledOnce();
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      request_id: requestId, user_email: userEmail, status: 'empty', operation: 'embedding', latency_ms: 7, retries: 0,
    }));
    expect(recordSuccess).not.toHaveBeenCalled();
    expect(requestsTotal.inc).toHaveBeenCalledExactlyOnceWith({ model: 'test-embed', status: 'empty' });
  });
});

describe('runEmbed terminal failure logging', () => {
  const input = { text: 'embed me', model: 'test-embed', requestId: 'terminal-embed', userEmail: 'embedding@example.test' };
  beforeEach(() => {
    vi.clearAllMocks();
    embedContent.mockReset();
    mockConfig.maxRetryWallMs = 60_000;
  });

  it.each([
    ['credential outage', 'PROVIDER_CREDENTIALS_UNAVAILABLE', 503,
      () => embedContent.mockRejectedValueOnce(Object.assign(new Error('internal credential details'), { code: 'CREDENTIAL_KMS_UNAVAILABLE' }))],
    ['nonretryable transport error', 'UPSTREAM_ERROR', 502,
      () => embedContent.mockRejectedValueOnce(new Error('synthetic transport error'))],
    ['nonretryable provider HTTP result', 405, 405,
      () => embedContent.mockResolvedValueOnce({ status: 405, data: { error: { message: 'Method not allowed' } }, latencyMs: 8 })],
  ])('logs exactly one terminal request for a %s', async (_case, code, httpStatus, setup) => {
    setup();
    expect(await runEmbed(input)).toMatchObject({ code, httpStatus, request_id: 'terminal-embed' });
    expect(embedContent).toHaveBeenCalledOnce();
    expect(returnKey).toHaveBeenCalledOnce();
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      request_id: 'terminal-embed', user_email: input.userEmail, status: 'error', operation: 'embedding', retries: 0,
    }));
  });

  it('does not log a retryable upstream failure as another terminal request', async () => {
    embedContent.mockResolvedValueOnce({ status: 503, latencyMs: 5 }).mockResolvedValueOnce({
      status: 405, data: { error: { message: 'Method not allowed' } }, latencyMs: 8,
    });
    expect(await runEmbed(input)).toMatchObject({ code: 405, httpStatus: 405 });
    expect(embedContent).toHaveBeenCalledTimes(2);
    expect(logRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      request_id: 'terminal-embed', user_email: input.userEmail, status: 'error', operation: 'embedding', retries: 1, latency_ms: 8,
    }));
  });
});
