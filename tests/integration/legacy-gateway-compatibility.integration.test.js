import { Readable } from 'node:stream';
import jwt from 'jsonwebtoken';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildTestServer, makeAdminToken, makeOwnerToken, makeToken, JWT_SECRET } from './helpers/setup.js';
import { getTicketById } from '../../src/db/tickets.js';
import { getToolsBucket } from '../../src/db/gridfs.js';
import { streamGenerateContent } from '../../src/services/gemini.js';
import { getQueue } from '../../src/queue/index.js';
import { createBatch } from '../../src/db/batches.js';
import { refundQuota } from '../../src/middleware/rateLimiter.js';

// Baseline for current /v1 consumers. The query-token assertions are temporary
// compatibility checks; remove them only with the frontend migration release.
let app;

beforeAll(async () => { app = await buildTestServer(); });
afterAll(async () => { await app.close(); });
afterEach(() => { vi.mocked(getTicketById).mockClear(); vi.mocked(getToolsBucket).mockClear(); });

describe('legacy gateway compatibility', () => {
  it.each([
    ['/v1/generate', { prompt: 'hello' }],
    ['/v1/generate/stream', { prompt: 'hello' }],
    ['/v1/generate/batch', { prompts: ['hello'] }],
  ])('applies the admin generation toggle before charging quota for %s', async (url, payload) => {
    const { isGenerationEnabled } = await import('../../src/redis/systemConfig.js');
    const { checkUserRateLimit, checkBatchRateLimit } = await import('../../src/middleware/rateLimiter.js');
    checkUserRateLimit.mockClear();
    checkBatchRateLimit.mockClear();
    isGenerationEnabled.mockResolvedValueOnce(false);
    const res = await app.inject({ method: 'POST', url, payload,
      headers: { authorization: 'Bearer ' + makeAdminToken() } });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('GENERATION_DISABLED');
    expect(checkUserRateLimit).not.toHaveBeenCalled();
    expect(checkBatchRateLimit).not.toHaveBeenCalled();
  });

  it('preserves bearer auth and synchronous generation response shapes', async () => {
    const headers = { authorization: `Bearer ${makeToken()}` };
    const auth = await app.inject({ method: 'GET', url: '/auth/me', headers });
    const generated = await app.inject({
      method: 'POST',
      url: '/v1/generate',
      headers,
      payload: { prompt: 'Say hello', model: 'test-model' },
    });

    expect(auth.statusCode).toBe(200);
    expect(auth.json()).toEqual({ email: 'user@test.com', role: 'user' });
    expect(generated.statusCode).toBe(200);
    expect(generated.json()).toEqual({
      text: 'Response to: Say hello',
      model: 'test-model',
      latency_ms: 123,
      retries: 0,
      status: 'success',
    });
  });

  it('preserves embeddings for both single-text and text-array inputs', async () => {
    for (const text of ['hello', ['hello']]) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/embeddings',
        headers: { authorization: `Bearer ${makeToken()}` },
        payload: { text },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ embedding: [0.1, 0.2, 0.3], model: 'text-embedding' });
    }
  });

  it('preserves batch admission fields and the queue status URL', async () => {
    const queue = {
      addBulk: vi.fn(async definitions => definitions.map(({ name, data, opts }) => ({
        id: opts.jobId,
        name,
        data,
      }))),
    };
    vi.mocked(getQueue).mockReturnValue(queue);

    const res = await app.inject({
      method: 'POST',
      url: '/v1/generate/batch',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: { prompts: ['first', 'second'], model: 'test-model' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      total: 2,
      jobs: [
        { request_id: expect.any(String), prompt_index: 0 },
        { request_id: expect.any(String), prompt_index: 1 },
      ],
    });
    expect(body.batch_id).toEqual(expect.any(String));
    expect(body.status_url).toBe(`/v1/queue/batch/${body.batch_id}`);
    expect(queue.addBulk).toHaveBeenCalledOnce();
    expect(vi.mocked(createBatch).mock.invocationCallOrder.at(-1))
      .toBeLessThan(queue.addBulk.mock.invocationCallOrder[0]);
    expect(vi.mocked(createBatch)).toHaveBeenCalledWith(body.batch_id, {
      jobIds: body.jobs.map(job => job.job_id),
      userEmail: 'user@test.com',
      total: 2,
    });
  });

  it('retains batch metadata and quota when addBulk has an ambiguous failure', async () => {
    vi.mocked(createBatch).mockClear();
    vi.mocked(refundQuota).mockClear();
    const queue = {
      addBulk: vi.fn().mockRejectedValue(new Error('connection dropped after command write')),
    };
    vi.mocked(getQueue).mockReturnValue(queue);

    const res = await app.inject({
      method: 'POST',
      url: '/v1/generate/batch',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: { prompts: ['first', 'second'], model: 'test-model' },
    });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({
      batch_id: expect.any(String),
      admission_status: 'unknown',
      status_url: expect.stringMatching(/^\/v1\/queue\/batch\//),
    });
    expect(createBatch).toHaveBeenCalledOnce();
    expect(refundQuota).not.toHaveBeenCalled();
  });

  it('allows a caller to read their own batch status without owner permissions', async () => {
    const { getBatch } = await import('../../src/db/batches.js');
    vi.mocked(getBatch).mockResolvedValueOnce({
      batch_id: 'batch-user',
      user_email: 'user@test.com',
      job_ids: ['job-1'],
      total: 1,
    });
    const queue = {
      getJob: vi.fn().mockResolvedValue({
        id: 'job-1',
        data: { prompt_index: 0 },
        returnvalue: { text: 'done' },
        getState: vi.fn().mockResolvedValue('completed'),
      }),
    };
    vi.mocked(getQueue).mockReturnValue(queue);

    const res = await app.inject({
      method: 'GET',
      url: '/v1/queue/batch/batch-user',
      headers: { authorization: `Bearer ${makeToken()}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ batch_id: 'batch-user', total: 1, completed: 1 });
    expect(getBatch).toHaveBeenCalledWith('batch-user', 'user@test.com', false);
  });

  it('preserves the owner queue status response envelope', async () => {
    const counts = { waiting: 2, active: 1, completed: 4, failed: 0, delayed: 0, paused: 0 };
    const queue = { name: 'gemini-batch', getJobCounts: vi.fn().mockResolvedValue(counts) };
    vi.mocked(getQueue).mockReturnValue(queue);

    const res = await app.inject({
      method: 'GET',
      url: '/v1/queue/status',
      headers: { authorization: `Bearer ${makeOwnerToken()}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ queue: 'gemini-batch', counts });
    expect(queue.getJobCounts).toHaveBeenCalledWith('waiting', 'active', 'completed', 'failed', 'delayed', 'paused');
  });

  it.each([
    ['paused even with zero paused jobs', () => true, true],
    ['running even with previously counted paused jobs', () => false, false],
    ['probe failure', () => { throw new Error('private probe failure'); }, undefined],
    ['non-boolean response', () => null, undefined],
    ['non-responsive probe', () => new Promise(() => {}), undefined],
  ])('reports the real global pause state or omits it: %s', async (_name, read, paused) => {
    const counts = { waiting: 2, active: 1, completed: 4, failed: 0, delayed: 0, paused: paused === false ? 3 : 0 };
    const queue = {
      name: 'gemini-batch',
      getJobCounts: vi.fn().mockResolvedValue(counts),
      isPaused: vi.fn(async () => read()),
      pause: vi.fn(),
      resume: vi.fn(),
    };
    vi.mocked(getQueue).mockReturnValue(queue);
    const res = await app.inject({
      method: 'GET',
      url: '/v1/queue/status',
      headers: { authorization: `Bearer ${makeOwnerToken()}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ queue: queue.name, counts, ...(paused === undefined ? {} : { paused }) });
    expect(queue.isPaused).toHaveBeenCalledOnce();
    expect(queue.pause).not.toHaveBeenCalled();
    expect(queue.resume).not.toHaveBeenCalled();
  });

  it('does not probe queue state when job counts fail', async () => {
    const queue = {
      getJobCounts: vi.fn().mockRejectedValue(new Error('queue counts unavailable')),
      isPaused: vi.fn(),
    };
    vi.mocked(getQueue).mockReturnValue(queue);
    const res = await app.inject({
      method: 'GET',
      url: '/v1/queue/status',
      headers: { authorization: `Bearer ${makeOwnerToken()}` },
    });
    expect(res.statusCode).toBe(500);
    expect(queue.isPaused).not.toHaveBeenCalled();
  });

  it.each([
    ['anonymous', undefined, 401],
    ['member', makeToken, 403],
    ['admin', makeAdminToken, 403],
  ])('does not expose the owner queue status or call BullMQ to %s', async (_role, token, status) => {
    const getQueueMock = vi.mocked(getQueue);
    getQueueMock.mockClear();
    const res = await app.inject({
      method: 'GET',
      url: '/v1/queue/status',
      ...(token ? { headers: { authorization: `Bearer ${token()}` } } : {}),
    });
    expect(res.statusCode).toBe(status);
    expect(getQueueMock).not.toHaveBeenCalled();
  });

  it('preserves model discovery and user analytics response envelopes', async () => {
    const headers = { authorization: `Bearer ${makeToken()}` };
    const models = await app.inject({ method: 'GET', url: '/v1/models/available', headers });
    const logs = await app.inject({ method: 'GET', url: '/v1/logs', headers });
    const usage = await app.inject({ method: 'GET', url: '/v1/usage', headers });

    expect(models.statusCode).toBe(200);
    expect(models.json()).toEqual({ models: ['test-model', 'fallback-1'] });
    expect(logs.statusCode).toBe(200);
    expect(logs.json()).toEqual({ total: 0, limit: 50, skip: 0, logs: [] });
    expect(usage.statusCode).toBe(200);
    expect(usage.json()).toEqual({
      overall: null, by_model: [], by_status: {},
      by_requested_modality: { text: 0, audio: 0, unclassified: 0 },
    });
  });

  it('keeps owner key inventory masked and array-shaped', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/keys',
      headers: { authorization: `Bearer ${makeOwnerToken()}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([{ key: 'AIza...xxxx', status: 'active' }]);
  });

  it('keeps the existing Gemini-shaped SSE response and stream headers', async () => {
    const chunk = { candidates: [{ content: { parts: [{ text: 'Hello' }] } }] };
    vi.mocked(streamGenerateContent).mockResolvedValueOnce({
      status: 200,
      bodyStream: Readable.from([`data: ${JSON.stringify(chunk)}\n\n`, 'data: [DONE]\n\n']),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/generate/stream',
      headers: { authorization: `Bearer ${makeToken()}`, origin: 'http://localhost:3000' },
      payload: { prompt: 'Say hello', model: 'test-model' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(res.headers['access-control-expose-headers']).toContain('X-Request-Id');
    expect(res.headers['x-model-used']).toBe('test-model');
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.body).toContain(`data: ${JSON.stringify(chunk)}`);
    expect(res.body).toContain('data: [DONE]');
  });

  it('filters fragmented Gemma events and preserves split UTF-8 in the visible text', async () => {
    const { getActiveFallbackModels } = await import('../../src/redis/modelConfig.js');
    getActiveFallbackModels.mockResolvedValueOnce(['gemma-4-test']);
    const parts = [{ text: 'private', thought: true }, { text: 'नमस्ते' }];
    const frame = Buffer.from('data:' + JSON.stringify({ candidates: [{ content: { parts } }] }) + '\r\n\r\n');
    const split = frame.indexOf('न') + 1;
    streamGenerateContent.mockResolvedValueOnce({
      status: 200, bodyStream: Readable.from([frame.subarray(0, split), frame.subarray(split)]),
    });
    const res = await app.inject({
      method: 'POST', url: '/v1/generate/stream',
      headers: { authorization: 'Bearer ' + makeToken(), origin: 'https://unlisted.example.test' },
      payload: { prompt: 'hi', model: 'gemma-4-test' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.body).toContain('नमस्ते');
    expect(res.body).not.toContain('private');
  });

  describe('GET /v1/tickets/:id/screenshot', () => {
    const screenshotId = '507f1f77bcf86cd799439011';
    const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

    function mockScreenshot(owner = 'user@test.com') {
      vi.mocked(getTicketById).mockResolvedValueOnce({
        id: 'ticket-1',
        user_email: owner,
        screenshot_id: screenshotId,
      });
      vi.mocked(getToolsBucket).mockResolvedValueOnce({
        openDownloadStream: vi.fn(() => Readable.from([image])),
      });
    }

    it('serves the same image to an authorized bearer-token consumer', async () => {
      mockScreenshot();
      const res = await app.inject({
        method: 'GET',
        url: '/v1/tickets/ticket-1/screenshot',
        headers: { authorization: `Bearer ${makeToken()}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('image/png');
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.rawPayload).toEqual(image);
    });

    it('still accepts the old query-token image URL during migration', async () => {
      mockScreenshot();
      const res = await app.inject({
        method: 'GET',
        url: `/v1/tickets/ticket-1/screenshot?token=${encodeURIComponent(makeToken())}`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.rawPayload).toEqual(image);
    });

    it('keeps ticket ownership checks after authentication', async () => {
      vi.mocked(getTicketById).mockResolvedValueOnce({
        id: 'ticket-1', user_email: 'someone-else@test.com', screenshot_id: screenshotId,
      });
      const res = await app.inject({
        method: 'GET',
        url: '/v1/tickets/ticket-1/screenshot',
        headers: { authorization: `Bearer ${makeToken()}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('FORBIDDEN');
      expect(getToolsBucket).not.toHaveBeenCalled();
    });
  });

  describe('POST /v1/users/:email/impersonate', () => {
    it('issues the existing read-only token only to the owner', async () => {
      const target = 'user@test.com';
      const url = `/v1/users/${encodeURIComponent(target)}/impersonate`;
      const denied = await app.inject({
        method: 'POST', url, headers: { authorization: `Bearer ${makeAdminToken()}` },
      });
      expect(denied.statusCode).toBe(403);

      const issued = await app.inject({
        method: 'POST', url, headers: { authorization: `Bearer ${makeOwnerToken()}` },
      });
      expect(issued.statusCode).toBe(200);
      const body = issued.json();
      expect(body.impersonating).toBe(target);
      expect(body.token).toEqual(expect.any(String));
      const claims = jwt.verify(body.token, JWT_SECRET);
      expect(claims).toMatchObject({
        email: target, role: 'user', impersonated: true, impersonator: 'owner@test.com',
      });
      expect(body.expires_in).toBe('1h');
      expect(claims.exp - claims.iat).toBe(3600);

      const read = await app.inject({
        method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${body.token}` },
      });
      expect(read.statusCode).toBe(200);

      const write = await app.inject({
        method: 'POST', url: '/v1/generate', headers: { authorization: `Bearer ${body.token}` },
        payload: { prompt: 'should not run' },
      });
      expect(write.statusCode).toBe(403);
      expect(write.json().code).toBe('IMPERSONATION_READ_ONLY');
    });
  });
});
