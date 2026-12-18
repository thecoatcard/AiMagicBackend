import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { buildTestServer, makeToken } from './helpers/setup.js';
import { getKey, disableKey, cooldownKey, evictUnavailableKey } from '../../src/redis/keyPool.js';
import { recordFailure } from '../../src/redis/modelHealth.js';
import { streamGenerateContent } from '../../src/services/gemini.js';
import { runGenerate } from '../../src/services/orchestrator.js';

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
    it('sends a stable malformed-response code and request ID, with no provider fragments', async () => {
      vi.mocked(runGenerate).mockResolvedValueOnce({
        error: 'Provider returned no content', code: 'MALFORMED_RESPONSE', httpStatus: 502,
        request_id: 'fixture-request-id', usageMetadata: { promptTokenCount: 7 },
      });
      const response = await app.inject({ method: 'POST', url: '/v1/generate', headers,
        payload: { prompt: 'fixture', model: 'test-model' } });
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        code: 'MALFORMED_RESPONSE', request_id: expect.any(String), usageMetadata: { promptTokenCount: 7 },
      });
      expect(response.body).not.toMatch(/fixture-fragment|fixture-private/);
    });
    it('passes an exact tool choice through the legacy generate route', async () => {
      const toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['draft_pdf_chapter'] } };
      const response = await app.inject({ method: 'POST', url: '/v1/generate', headers,
        payload: { prompt: 'fixture', model: 'test-model', toolConfig } });
      expect(response.statusCode).toBe(200);
      expect(runGenerate).toHaveBeenLastCalledWith(expect.objectContaining({ options: expect.objectContaining({ toolConfig }) }));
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

    it('should accept systemInstruction of 8193 and 32768 chars, and reject 32769 chars with 400', async () => {
      for (const len of [8193, 32768]) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/generate',
          headers,
          payload: { prompt: 'Test', model: 'test-model', systemInstruction: 'a'.repeat(len) },
        });
        expect(res.statusCode).toBe(200);
      }
      const tooLong = await app.inject({
        method: 'POST',
        url: '/v1/generate',
        headers,
        payload: { prompt: 'Test', model: 'test-model', systemInstruction: 'a'.repeat(32769) },
      });
      expect(tooLong.statusCode).toBe(400);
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

    it('should accept systemInstruction of 8193 and 32768 chars on stream, and reject 32769 chars with 400', async () => {
      for (const len of [8193, 32768]) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/generate/stream',
          headers,
          payload: { prompt: 'Test stream', systemInstruction: 'a'.repeat(len) },
        });
        expect([200, 500, 502]).toContain(res.statusCode);
      }
      const tooLong = await app.inject({
        method: 'POST',
        url: '/v1/generate/stream',
        headers,
        payload: { prompt: 'Test stream', systemInstruction: 'a'.repeat(32769) },
      });
      expect(tooLong.statusCode).toBe(400);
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
