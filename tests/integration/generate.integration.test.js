import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { buildTestServer, makeToken } from './helpers/setup.js';
import { getKey, disableKey, cooldownKey, evictUnavailableKey } from '../../src/redis/keyPool.js';
import { recordFailure } from '../../src/redis/modelHealth.js';
import { streamGenerateContent } from '../../src/services/gemini.js';
import { checkUserRateLimit, refundQuota } from '../../src/middleware/rateLimiter.js';
import { runEmbed, runGenerate } from '../../src/services/orchestrator.js';
import { getActiveFallbackModels, ALL_SUPPORTED_MODELS } from '../../src/redis/modelConfig.js';
import { parseFileToContent } from '../../src/services/fileParsers.js';
import { decrementUserUsage } from '../../src/db/users.js';

let app;

beforeAll(async () => { app = await buildTestServer(); });
afterAll(async () => { await app.close(); });

// ═══════════════════════════════════════════════════════════════════════════════
// 3. GENERATE ENDPOINT — request/response contract
// ═══════════════════════════════════════════════════════════════════════════════
describe('Generate Integration', () => {
  const token = makeToken();
  const headers = { authorization: `Bearer ${token}` };

  it.each(['/v1/generate', '/v1/generate/stream'])('checks %s input before charging a request', async url => {
    const { checkUserRateLimit } = await import('../../src/middleware/rateLimiter.js');
    checkUserRateLimit.mockClear();
    for (const payload of [{}, { prompt: 'hi', model: 'not-configured' }, { images: [{ mimeType: 'image/png' }] }]) {
      const response = await app.inject({ method: 'POST', url, headers, payload });
      expect(response.statusCode).toBe(400);
      expect(['BAD_REQUEST', 'INVALID_MODEL']).toContain(response.json().code);
    }
    expect(checkUserRateLimit).not.toHaveBeenCalled();
  });

  describe('POST /v1/generate', () => {
    const spreadsheet = { mimeType: 'text/csv', data: 'YQ==', name: 'sample.csv' };
    const resetAccountingMocks = () => {
      for (const fn of [checkUserRateLimit, refundQuota, decrementUserUsage, runGenerate, parseFileToContent, getActiveFallbackModels]) {
        vi.mocked(fn).mockClear();
      }
    };

    it.each([
      {},
      { model: 'not-a-model' },
      { images: [{ mimeType: 'image/png', type: 'base64' }] },
      { images: [{ mimeType: 'image/png', type: 'url' }] },
      { images: [{ mimeType: 'image/png', type: 'url', url: 'http://example.test/image.png' }] },
    ])('rejects cheap invalid input before quota, model lookup, or parsing: %j', async payload => {
      resetAccountingMocks();
      const res = await app.inject({ method: 'POST', url: '/v1/generate', headers, payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('BAD_REQUEST');
      for (const fn of [checkUserRateLimit, refundQuota, decrementUserUsage, runGenerate, parseFileToContent, getActiveFallbackModels]) {
        expect(fn).not.toHaveBeenCalled();
      }
    });

    it('does not do paid validation or refund after authentication, account, or quota rejection', async () => {
      resetAccountingMocks();
      const payload = { files: [spreadsheet], model: ALL_SUPPORTED_MODELS[0] };
      const unauthenticated = await app.inject({ method: 'POST', url: '/v1/generate', payload });
      expect(unauthenticated.statusCode).toBe(401);
      const blocked = await app.inject({ method: 'POST', url: '/v1/generate', payload,
        headers: { authorization: 'Bearer ' + makeToken({ email: 'blocked@test.com' }) } });
      expect(blocked.statusCode).toBe(403);
      expect(checkUserRateLimit).not.toHaveBeenCalled();
      vi.mocked(checkUserRateLimit).mockImplementationOnce(async (_, reply) => {
        reply.code(429).send({ error: 'Fixture rate limit', code: 'RATE_LIMIT_EXCEEDED' });
      });
      const denied = await app.inject({ method: 'POST', url: '/v1/generate', headers, payload });
      expect(denied.statusCode).toBe(429);
      expect(checkUserRateLimit).toHaveBeenCalledOnce();
      for (const fn of [refundQuota, decrementUserUsage, runGenerate, parseFileToContent, getActiveFallbackModels]) {
        expect(fn).not.toHaveBeenCalled();
      }
    });

    it('rejects an unconfigured dynamic model before charging or parsing', async () => {
      resetAccountingMocks();
      const res = await app.inject({ method: 'POST', url: '/v1/generate', headers,
        payload: { prompt: 'test', model: 'fixture-unsupported-model', files: [spreadsheet] } });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('INVALID_MODEL');
      expect(getActiveFallbackModels).toHaveBeenCalledOnce();
      expect(checkUserRateLimit).not.toHaveBeenCalled();
      expect(refundQuota).not.toHaveBeenCalled();
      expect(decrementUserUsage).not.toHaveBeenCalled();
      expect(parseFileToContent).not.toHaveBeenCalled();
      expect(runGenerate).not.toHaveBeenCalled();
    });

    it.each(['user', 'admin', 'owner'])('credits only the counters charged when spreadsheet parsing rejects a %s', async role => {
      resetAccountingMocks();
      const email = role + '@test.com';
      vi.mocked(parseFileToContent).mockImplementationOnce(() => { throw new Error('No readable spreadsheet data'); });
      const res = await app.inject({ method: 'POST', url: '/v1/generate',
        headers: { authorization: 'Bearer ' + makeToken({ email, role }) }, payload: { files: [spreadsheet] } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'No readable spreadsheet data', code: 'BAD_REQUEST' });
      expect(checkUserRateLimit).toHaveBeenCalledOnce();
      expect(parseFileToContent).toHaveBeenCalledOnce();
      expect(vi.mocked(checkUserRateLimit).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(parseFileToContent).mock.invocationCallOrder[0]);
      expect(runGenerate).not.toHaveBeenCalled();
      if (role === 'user') {
        expect(refundQuota).toHaveBeenCalledExactlyOnceWith(email, 1);
        expect(decrementUserUsage).not.toHaveBeenCalled();
      } else {
        expect(decrementUserUsage).toHaveBeenCalledExactlyOnceWith(email, 1);
        expect(refundQuota).not.toHaveBeenCalled();
      }
    });

    it('charges valid input once and preserves the existing provider failure refund', async () => {
      resetAccountingMocks();
      vi.mocked(getActiveFallbackModels).mockResolvedValueOnce(['fixture-approved-dynamic']);
      const valid = await app.inject({ method: 'POST', url: '/v1/generate', headers,
        payload: { prompt: 'test', model: 'fixture-approved-dynamic', files: [spreadsheet] } });
      expect(valid.statusCode).toBe(200);
      expect(checkUserRateLimit).toHaveBeenCalledOnce();
      expect(getActiveFallbackModels).toHaveBeenCalledOnce();
      expect(parseFileToContent).toHaveBeenCalledOnce();
      expect(runGenerate).toHaveBeenCalledOnce();
      expect(refundQuota).not.toHaveBeenCalled();

      resetAccountingMocks();
      vi.mocked(runGenerate).mockResolvedValueOnce({ error: 'Fixture upstream unavailable', code: 'UPSTREAM_ERROR', httpStatus: 502 });
      const failed = await app.inject({ method: 'POST', url: '/v1/generate', headers,
        payload: { prompt: 'test', model: ALL_SUPPORTED_MODELS[0] } });
      expect(failed.statusCode).toBe(502);
      expect(failed.json()).toEqual({ error: 'Fixture upstream unavailable', code: 'UPSTREAM_ERROR' });
      expect(checkUserRateLimit).toHaveBeenCalledOnce();
      expect(runGenerate).toHaveBeenCalledOnce();
      expect(refundQuota).toHaveBeenCalledExactlyOnceWith('user@test.com', 1);
      expect(decrementUserUsage).not.toHaveBeenCalled();
    });

    it('should accept { prompt, model } and return { text, model, latency_ms, retries, status }', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/generate',
        headers,
        payload: { prompt: 'Hello world', model: 'test-model' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toHaveProperty('text');
      expect(body).toHaveProperty('model');
      expect(body).toHaveProperty('latency_ms');
      expect(body).toHaveProperty('retries');
      expect(body).toHaveProperty('status', 'success');
      expect(typeof body.text).toBe('string');
      expect(typeof body.latency_ms).toBe('number');
    });

    it('should accept optional fields: temperature, maxOutputTokens, systemInstruction', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/generate',
        headers,
        payload: {
          prompt: 'Test prompt',
          model: 'test-model',
          temperature: 0.7,
          maxOutputTokens: 1000,
          systemInstruction: 'You are helpful.',
        },
      });
      expect(res.statusCode).toBe(200);
    });

    it('should accept history array with { role, text } items', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/generate',
        headers,
        payload: {
          prompt: 'Continue',
          history: [
            { role: 'user', text: 'Hello' },
            { role: 'model', text: 'Hi!' },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
    });

    it('should reject empty body (no prompt, images, or files) with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/generate',
        headers,
        payload: {},
      });
      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body).toHaveProperty('error');
      expect(body).toHaveProperty('code', 'BAD_REQUEST');
    });

    it('should reject temperature out of range with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/generate',
        headers,
        payload: { prompt: 'test', temperature: 5 },
      });
      expect(res.statusCode).toBe(400);
    });

    it('should accept images array with base64 type', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/generate',
        headers,
        payload: {
          prompt: 'Describe this image',
          images: [{ type: 'base64', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
        },
      });
      expect(res.statusCode).toBe(200);
    });

    it('should require auth (401 without token)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/generate',
        payload: { prompt: 'test' },
      });
      expect(res.statusCode).toBe(401);
    });
  });

  it('preserves a single text with its omitted model and accepts 32 ordered texts', async () => {
    vi.mocked(runEmbed).mockClear();
    const single = await app.inject({ method: 'POST', url: '/v1/embeddings', headers, payload: { text: 'one' } });
    expect(single.statusCode).toBe(200);
    expect(runEmbed).toHaveBeenNthCalledWith(1, { text: 'one', model: undefined, userEmail: expect.any(String) });
    const text = Array.from({ length: 32 }, (_, index) => 'text ' + index);
    const batch = await app.inject({ method: 'POST', url: '/v1/embeddings', headers,
      payload: { text, model: 'gemini-embedding-2-preview' } });
    expect(batch.statusCode).toBe(200);
    expect(runEmbed).toHaveBeenNthCalledWith(2, { text, model: 'gemini-embedding-2-preview', userEmail: expect.any(String) });
  });

  it.each(['gemini-embedding-2', 'gemini-embedding-001'])('keeps the supported legacy model %s', async model => {
    vi.mocked(runEmbed).mockClear();
    const res = await app.inject({ method: 'POST', url: '/v1/embeddings', headers, payload: { text: 'test', model } });
    expect(res.statusCode).toBe(200);
    expect(runEmbed).toHaveBeenCalledExactlyOnceWith({ text: 'test', model, userEmail: expect.any(String) });
  });

  it.each([
    [{ text: Array.from({ length: 33 }, () => 'test') }, 'FST_ERR_VALIDATION'],
    [{ text: 'test', model: 'gemini-embedding-unknown' }, 'INVALID_MODEL'],
    [{ text: 'test', model: 'gemini-3.5-flash-lite' }, 'INVALID_MODEL'],
    [{ text: 'test', model: 'embed_default' }, 'INVALID_MODEL'],
  ])('rejects unsupported legacy embed requests before provider work or charging', async (payload, code) => {
    vi.mocked(runEmbed).mockClear();
    vi.mocked(checkUserRateLimit).mockClear();
    vi.mocked(refundQuota).mockClear();
    const res = await app.inject({ method: 'POST', url: '/v1/embeddings', headers, payload });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe(code);
    expect(runEmbed).not.toHaveBeenCalled();
    expect(checkUserRateLimit).not.toHaveBeenCalled();
    expect(refundQuota).not.toHaveBeenCalled();
  });

  it.each([
    ['EMPTY_RESPONSE', 502, 'Provider returned no usable embeddings'],
    ['PROVIDER_CREDENTIALS_UNAVAILABLE', 503, 'Provider credentials are temporarily unavailable'],
    ['UPSTREAM_ERROR', 502, 'Upstream error'],
    [405, 405, 'Method not allowed'],
  ])('preserves embedding error %s and refunds quota once', async (code, httpStatus, error) => {
    vi.mocked(refundQuota).mockClear();
    vi.mocked(runEmbed).mockResolvedValueOnce({ error, code, httpStatus, request_id: 'embed-terminal-route' });
    const res = await app.inject({ method: 'POST', url: '/v1/embeddings', headers, payload: { text: 'test' } });
    expect(res.statusCode).toBe(httpStatus);
    expect(res.json()).toEqual({ error, code, request_id: 'embed-terminal-route' });
    expect(refundQuota).toHaveBeenCalledExactlyOnceWith(expect.any(String), 1);
  });

  describe('POST /v1/generate/stream', () => {
    it('quarantines a leaked streamed credential before retrying', async () => {
      const bodyStream = { on: vi.fn(), destroy: vi.fn(), json: vi.fn(async () => ({ error: { message: 'API key reported as leaked' } })) };
      vi.mocked(getKey).mockResolvedValueOnce('leaked-test-key').mockResolvedValueOnce(null);
      vi.mocked(streamGenerateContent).mockResolvedValueOnce({ status: 400, bodyStream });
      const res = await app.inject({ method: 'POST', url: '/v1/generate/stream', headers, payload: { prompt: 'Hello', model: 'test-model' } });
      expect(res.statusCode).toBe(503);
      expect(disableKey).toHaveBeenCalledWith('leaked-test-key', 'key_leaked');
      expect(bodyStream.json).toHaveBeenCalled();
      expect(bodyStream.destroy).toHaveBeenCalled();
    });

    it('evicts an unavailable credential and streams with the next key', async () => {
      const gone = Object.assign(new Error('record gone'), { code: 'CREDENTIAL_UNAVAILABLE' });
      const bodyStream = { on: vi.fn(), destroy: vi.fn(), json: vi.fn(async () => ({ error: { message: 'API key reported as leaked' } })) };
      vi.mocked(getKey).mockResolvedValueOnce('cred-gone').mockResolvedValueOnce('cred-ok').mockResolvedValueOnce(null);
      vi.mocked(streamGenerateContent).mockRejectedValueOnce(gone).mockResolvedValueOnce({ status: 400, bodyStream });
      vi.mocked(recordFailure).mockClear();
      vi.mocked(cooldownKey).mockClear();
      vi.mocked(streamGenerateContent).mockClear();
      await app.inject({ method: 'POST', url: '/v1/generate/stream', headers, payload: { prompt: 'Hello', model: 'test-model' } });
      expect(evictUnavailableKey).toHaveBeenCalledWith('cred-gone');
      expect(streamGenerateContent).toHaveBeenCalledTimes(2);
      expect(recordFailure).not.toHaveBeenCalled();
      expect(cooldownKey).not.toHaveBeenCalled();
    });

    it('fails fast with a generic 503 on a key provider outage and leaves model health alone', async () => {
      const outage = Object.assign(new Error('kms secret detail'), { code: 'CREDENTIAL_KMS_UNAVAILABLE' });
      vi.mocked(getKey).mockResolvedValueOnce('cred-1');
      vi.mocked(streamGenerateContent).mockReset().mockRejectedValueOnce(outage);
      vi.mocked(recordFailure).mockClear();
      vi.mocked(cooldownKey).mockClear();
      const res = await app.inject({ method: 'POST', url: '/v1/generate/stream', headers, payload: { prompt: 'Hello', model: 'test-model' } });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'PROVIDER_CREDENTIALS_UNAVAILABLE' });
      expect(res.body).not.toContain('kms secret detail');
      expect(recordFailure).not.toHaveBeenCalled();
      expect(cooldownKey).not.toHaveBeenCalled();
    });

    it('should accept same body shape as /v1/generate', async () => {
      // Stream endpoint should accept the request — it may fail during streaming,
      // but the contract (request shape acceptance) is what we test.
      const res = await app.inject({
        method: 'POST',
        url: '/v1/generate/stream',
        headers,
        payload: { prompt: 'Hello stream' },
      });
      // Accept 200 (success), 500 (stream plumbing), or 502 (upstream mock)
      // The important contract is that it doesn't 400 with valid input
      expect([200, 500, 502]).toContain(res.statusCode);
    });

    it('should reject empty body with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/generate/stream',
        headers,
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    });
  });
});
