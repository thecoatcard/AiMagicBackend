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
import { getKey, returnKey, cooldownKey, evictUnavailableKey } from '../../src/redis/keyPool.js';
import { recordFailure, recordSuccess } from '../../src/redis/modelHealth.js';
import { logRequest } from '../../src/db/logger.js';
import { requestsTotal } from '../../src/metrics/index.js';
import { recordFailureRateTick } from '../../src/redis/systemConfig.js';
import { runEmbed, runImageGeneration } from '../../src/services/orchestrator.js';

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

  it('returns text on 200 response', async () => {
    const result = await runGenerate({ prompt: 'hi', model: 'gemini-2.5-flash' });
    expect(result.error).toBeUndefined();
    expect(result.text).toBe('Hello world');
    expect(result.model).toBe('gemini-2.5-flash');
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
