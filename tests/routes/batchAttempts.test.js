import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const state = vi.hoisted(() => ({ addBulk: null, getJob: vi.fn(), limit: vi.fn(async () => {}), queueUnavailable: false, generationEnabled: true }));

vi.mock('../../src/middleware/rateLimiter.js', () => ({
  checkBatchRateLimit: state.limit,
  refundQuota: vi.fn(async () => {}),
}));
vi.mock('../../src/redis/systemConfig.js', () => ({
  isGenerationEnabled: async () => state.generationEnabled,
}));
vi.mock('../../src/redis/modelConfig.js', () => ({ ALL_SUPPORTED_MODELS: ['fixture-model'], getActiveFallbackModels: async () => ['configured-model'] }));
vi.mock('../../src/queue/index.js', () => ({
  getQueue: () => {
    if (state.queueUnavailable) throw new Error('queue fixture unavailable');
    return { addBulk: (...args) => state.addBulk(...args), getJob: state.getJob, getJobState: state.getJobState };
  },
}));
vi.mock('../../src/db/batchUsageSettlement.js', () => ({ chargeBatchUsage: vi.fn(async () => true) }));
vi.mock('../../src/db/batches.js', () => ({ createBatch: vi.fn(async () => ({})), getBatch: vi.fn(), markBatchAdmissionAccepted: vi.fn(async () => {}),
  claimBatchSubmission: vi.fn(), markBatchNotQueued: vi.fn(async () => {}) }));

const { batchRoutes } = await import('../../src/routes/batch.js');
const { batchStatusRoutes } = await import('../../src/routes/queue.js');
const { getBatch, createBatch, markBatchAdmissionAccepted, claimBatchSubmission, markBatchNotQueued } = await import('../../src/db/batches.js');
const { refundQuota } = await import('../../src/middleware/rateLimiter.js');

it('does not count unavailable batch output as pending forever', async () => {
  getBatch.mockResolvedValueOnce({ total: 4, job_ids: ['expired', 'gone-after-read', 'ok', 'waiting'] });
  state.getJob.mockImplementation(async id => id === 'expired' ? null : {
    getState: async () => ({ 'gone-after-read': 'unknown', ok: 'completed', waiting: 'waiting' })[id],
    returnvalue: { text: 'done' },
  });
  const app = Fastify();
  try {
    await app.register(batchStatusRoutes);
    const reply = await app.inject('/v1/queue/batch/fixture');
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toMatchObject({ total: 4, completed: 1, failed: 0, unavailable: 2, pending: 1 });
  } finally {
    await app.close();
  }
});

it('returns a stable public failure without accessing a worker error message', async () => {
  getBatch.mockResolvedValueOnce({ total: 1, job_ids: ['failed-job'] });
  const rawFailure = vi.fn(() => 'fixture downstream diagnostic');
  state.getJob.mockResolvedValueOnce({
    getState: async () => 'failed',
    get failedReason() { return rawFailure(); },
  });
  const app = Fastify();
  try {
    await app.register(batchStatusRoutes);
    const reply = await app.inject('/v1/queue/batch/fixture');
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toMatchObject({ failed: 1, pending: 0, jobs: [{
      job_id: 'failed-job', state: 'failed', code: 'BATCH_JOB_FAILED', error: 'This batch job could not be completed.',
    }] });
    expect(rawFailure).not.toHaveBeenCalled();
    expect(reply.body).not.toContain('fixture downstream diagnostic');
  } finally { await app.close(); }
});

it.each([true, false])('only reports completed when a raced terminal result is confirmed (%s)', async recovered => {
  getBatch.mockResolvedValueOnce({ total: 1, job_ids: ['raced-job'] });
  const result = { text: 'fixture answer' };
  state.getJob.mockResolvedValueOnce({ returnvalue: null, getState: async () => 'completed' })
    .mockResolvedValueOnce(recovered ? { returnvalue: result, getState: async () => 'completed' } : null);
  const app = Fastify();
  try {
    await app.register(batchStatusRoutes);
    const reply = await app.inject('/v1/queue/batch/fixture');
    expect(reply.statusCode).toBe(200);
    if (recovered) {
      expect(reply.json()).toMatchObject({ completed: 1, unavailable: 0, jobs: [{ state: 'completed', result }] });
    } else {
      expect(reply.json()).toMatchObject({ completed: 0, unavailable: 1, pending: 0,
        jobs: [{ state: 'unknown', code: 'BATCH_JOB_RESULT_UNAVAILABLE' }] });
    }
  } finally { await app.close(); }
});

it('bounds an unavailable queue and does not treat uncertain enqueue as safe to refund', async () => {
  const hold = Promise.withResolvers();
  getBatch.mockResolvedValueOnce({ total: 1, job_ids: ['held'] });
  state.getJob.mockReturnValueOnce(hold.promise);
  state.addBulk = vi.fn(() => hold.promise);
  vi.mocked(refundQuota).mockClear();
  const app = Fastify();
  try {
    await app.register(batchStatusRoutes, { queueTimeoutMs: 20 });
    await app.register(batchRoutes, { queueTimeoutMs: 20 });
    const status = await app.inject('/v1/queue/batch/fixture');
    expect(status.statusCode).toBe(503);
    expect(status.json()).toMatchObject({ code: 'BATCH_STATUS_UNAVAILABLE' });
    const admitted = await app.inject({ method: 'POST', url: '/v1/generate/batch', payload: { prompts: ['example'] } });
    expect(admitted.statusCode).toBe(202);
    expect(admitted.json()).toMatchObject({ admission_status: 'unknown', status_url: expect.any(String) });
    expect(state.addBulk).toHaveBeenCalledOnce();
    expect(refundQuota).not.toHaveBeenCalled();
  } finally {
    hold.resolve(null);
    await app.close();
  }
});

it('preserves the batch ID on an incomplete enqueue receipt and recognizes a later positive acknowledgment', async () => {
  const late = Promise.withResolvers();
  markBatchAdmissionAccepted.mockClear();
  createBatch.mockClear();
  state.addBulk = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValueOnce([]);
  const app = Fastify();
  try {
    await app.register(batchRoutes, { queueTimeoutMs: 40 });
    const create = () => app.inject({ method: 'POST', url: '/v1/generate/batch', payload: { prompts: ['a'] } });
    const first = await create();
    expect(first.statusCode).toBe(202);
    const id = first.json().batch_id;
    expect(first.json().admission_status).toBe('unknown');
    expect(createBatch).toHaveBeenCalledOnce();
    expect(markBatchAdmissionAccepted).not.toHaveBeenCalled();
    late.resolve([{ id: first.json().jobs[0].job_id }]);
    await vi.waitFor(() => expect(markBatchAdmissionAccepted).toHaveBeenCalledExactlyOnceWith(id));
    const incomplete = await create();
    expect(incomplete.statusCode).toBe(202);
    expect(incomplete.json()).toMatchObject({ admission_status: 'unknown', status_url: expect.any(String) });
    expect(markBatchAdmissionAccepted).toHaveBeenCalledOnce();
  } finally { await app.close(); }
});

it('readback distinguishes missing unconfirmed jobs from expired results and persists positive evidence', async () => {
  const app = Fastify();
  markBatchAdmissionAccepted.mockClear();
  const batch = { total: 2, job_ids: ['first', 'second'], admission_status: 'unknown' };
  getBatch.mockResolvedValueOnce(batch).mockResolvedValueOnce(batch)
    .mockResolvedValueOnce({ ...batch, admission_status: 'accepted' });
  const present = { getState: async () => 'waiting' };
  state.getJob.mockReset().mockResolvedValueOnce(present).mockResolvedValueOnce(null)
    .mockResolvedValueOnce(present).mockResolvedValueOnce(present)
    .mockResolvedValueOnce(present).mockResolvedValueOnce(null);
  try {
    await app.register(batchStatusRoutes);
    const path = '/v1/queue/batch/fixture';
    const uncertain = (await app.inject(path)).json();
    expect(uncertain).toMatchObject({ admission_status: 'unknown', admission_unconfirmed_jobs: 1,
      jobs: [{ state: 'waiting' }, { state: 'unknown', code: 'BATCH_ADMISSION_UNCONFIRMED' }] });
    expect(uncertain.jobs.every(item => !Object.hasOwn(item, 'observed'))).toBe(true);
    expect(markBatchAdmissionAccepted).not.toHaveBeenCalled();
    expect((await app.inject(path)).json()).toMatchObject({ admission_status: 'accepted' });
    expect(markBatchAdmissionAccepted).toHaveBeenCalledExactlyOnceWith('fixture');
    expect((await app.inject(path)).json()).toMatchObject({ admission_status: 'accepted',
      jobs: [{ state: 'waiting' }, { state: 'deleted' }] });
  } finally { await app.close(); }
});

it('claims a keyed batch once across concurrent submissions and detects changed payloads before quota', async () => {
  const hold = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const ids = new Map();
  claimBatchSubmission.mockReset().mockImplementation(async input => {
    const existing = ids.get(input.token);
    if (existing) return { created: false, record: existing };
    const record = { batch_id: input.batchId, job_ids: input.jobIds, total: input.jobIds.length,
      payload_hash: input.payloadHash, admission_status: 'unknown' };
    ids.set(input.token, record);
    return { created: true, record };
  });
  markBatchAdmissionAccepted.mockReset().mockImplementation(async () => {
    ids.get('same-token').admission_status = 'accepted';
  });
  state.limit.mockClear();
  state.addBulk = vi.fn(async definitions => {
    entered.resolve();
    await hold.promise;
    return definitions.map(item => ({ id: item.opts.jobId }));
  });
  const app = Fastify();
  try {
    app.decorateRequest('user', null);
    app.addHook('onRequest', async request => { request.user = { email: 'fixture@example.test' }; });
    await app.register(batchRoutes);
    const post = (prompt = 'fixture') => app.inject({ method: 'POST', url: '/v1/generate/batch',
      headers: { 'idempotency-key': 'same-token' }, payload: { prompts: [prompt] } });
    const first = post();
    await entered.promise;
    const inProgress = await post();
    expect(inProgress.statusCode).toBe(202);
    const conflict = await post('different');
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().code).toBe('IDEMPOTENCY_CONFLICT');
    hold.resolve();
    const accepted = await first;
    expect(accepted.statusCode).toBe(200);
    const replay = await post();
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(accepted.json());
    expect(inProgress.json().batch_id).toBe(accepted.json().batch_id);
    expect(inProgress.json().jobs).toEqual(accepted.json().jobs);
    expect(state.addBulk).toHaveBeenCalledOnce();
    expect(state.limit).toHaveBeenCalledOnce();
  } finally {
    markBatchAdmissionAccepted.mockReset().mockResolvedValue(undefined);
    hold.resolve();
    await app.close();
  }
});

it('records a definite not-queued disposition for a keyed quota denial', async () => {
  let saved;
  claimBatchSubmission.mockReset().mockImplementation(async input => {
    if (saved) return { created: false, record: saved };
    saved = { batch_id: input.batchId, job_ids: input.jobIds, payload_hash: input.payloadHash, admission_status: 'unknown' };
    return { created: true, record: saved };
  });
  markBatchNotQueued.mockReset().mockImplementation(async () => { saved.admission_status = 'not_queued'; });
  state.limit.mockClear().mockImplementationOnce(async (_request, reply) => { reply.code(429).send({ error: 'fixture quota' }); });
  state.addBulk = vi.fn();
  const app = Fastify();
  try {
    app.decorateRequest('user', null);
    app.addHook('onRequest', async request => { request.user = { email: 'fixture@example.test' }; });
    await app.register(batchRoutes);
    const post = () => app.inject({ method: 'POST', url: '/v1/generate/batch',
      headers: { 'idempotency-key': 'denied-token' }, payload: { prompts: ['fixture'] } });
    expect((await post()).statusCode).toBe(429);
    await vi.waitFor(() => expect(markBatchNotQueued).toHaveBeenCalledWith(saved.batch_id));
    const replay = await post();
    expect(replay.statusCode).toBe(409);
    expect(replay.json()).toMatchObject({ code: 'BATCH_NOT_QUEUED', batch_id: saved.batch_id });
    expect(state.addBulk).not.toHaveBeenCalled();
    expect(state.limit).toHaveBeenCalledOnce();
  } finally {
    markBatchNotQueued.mockReset().mockResolvedValue(undefined);
    await app.close();
  }
});

it('bounds inline batch output while preserving all job states and exposing the next page', async () => {
  const app = Fastify();
  const batch = { batch_id: 'b', total: 3, job_ids: ['a', 'b', 'c'], admission_status: 'accepted' };
  const results = { a: { text: 'a'.repeat(300_000) }, b: { text: 'b'.repeat(300_000) } };
  state.getJobState = vi.fn(id => id === 'c' ? 'waiting' : 'completed');
  state.getJob.mockReset().mockImplementation(async id => ({
    getState: async () => id === 'c' ? 'waiting' : 'completed', returnvalue: results[id],
  }));
  getBatch.mockResolvedValueOnce(batch).mockResolvedValueOnce(batch);
  try {
    await app.register(batchStatusRoutes);
    const first = await app.inject('/v1/queue/batch/b');
    expect(first.statusCode).toBe(200);
    expect(first.rawPayload.length).toBeLessThan(512 * 1024 + 2048);
    const one = first.json();
    expect(one).toMatchObject({ completed: 2, pending: 1, results_next_offset: 1,
      jobs: [{ job_id: 'a', result: results.a }, { job_id: 'b', result_status: 'paged' }, { job_id: 'c', state: 'waiting' }] });
    expect(one.jobs[1]).not.toHaveProperty('result');
    const two = (await app.inject('/v1/queue/batch/b?results_offset=1')).json();
    expect(two.jobs[1].result).toEqual(results.b);
    expect(two.jobs[0]).not.toHaveProperty('result');
    expect(two).not.toHaveProperty('results_next_offset');
    expect(state.getJobState).toHaveBeenCalledWith('a');
  } finally {
    state.getJobState = undefined;
    await app.close();
  }
});

it('serves oversized legacy results as bounded chunks only for the batch that owns them', async () => {
  const app = Fastify();
  const batch = { batch_id: 'b', total: 1, job_ids: ['big'], admission_status: 'accepted' };
  const result = { text: 'é'.repeat(300_000) };
  const full = Buffer.from(JSON.stringify(result), 'utf8');
  getBatch.mockResolvedValueOnce(batch).mockResolvedValueOnce(batch).mockResolvedValueOnce(batch)
    .mockRejectedValueOnce(Object.assign(new Error('fixture denied'), { code: 'FORBIDDEN' }));
  state.getJob.mockReset().mockResolvedValue({ getState: async () => 'completed', returnvalue: result });
  try {
    await app.register(batchStatusRoutes);
    const list = (await app.inject('/v1/queue/batch/b')).json();
    const row = list.jobs[0];
    expect(row).toMatchObject({ job_id: 'big', result_status: 'separate', result_url: '/v1/queue/batch/b/results/big' });
    expect(row).not.toHaveProperty('result');
    const first = (await app.inject(row.result_url)).json();
    const second = (await app.inject(row.result_url + '?offset=' + first.next_offset)).json();
    expect(first.total_bytes).toBe(full.length);
    expect(Buffer.from(first.chunk_base64, 'base64')).toEqual(full.subarray(0, first.next_offset));
    expect(Buffer.from(second.chunk_base64, 'base64')).toEqual(full.subarray(first.next_offset, second.next_offset));
    expect((await app.inject(row.result_url)).statusCode).toBe(403);
  } finally { await app.close(); }
});

describe('batch route', () => {
  it('leaves the attempt count to the queue defaults (QUEUE_ATTEMPTS)', async () => {
    state.addBulk = vi.fn(async definitions => definitions.map(item => ({ id: item.opts.jobId })));
    const app = Fastify();
    await app.register(batchRoutes);
    const res = await app.inject({ method: 'POST', url: '/v1/generate/batch', payload: { prompts: ['a', 'b'] } });
    await app.close();

    expect(res.statusCode).toBe(200);
    const [definitions] = state.addBulk.mock.calls[0];
    // BullMQ merges defaultJobOptions into each addBulk job; a per-job value would override it.
    for (const definition of definitions) expect(definition.opts).not.toHaveProperty('attempts');
  });

  it.each([
    [{ prompts: ['hi'], model: 'unknown-model' }, 'INVALID_MODEL'],
    [{ prompts: ['   '] }, 'INVALID_REQUEST'],
    [{ prompts: ['a'], maxOutputTokens: 16385 }, 'FST_ERR_VALIDATION'],
  ])('rejects invalid work before spending batch quota', async (payload, code) => {
    state.limit.mockClear();
    state.addBulk = vi.fn(async () => []);
    const app = Fastify();
    try {
      await app.register(batchRoutes);
      const response = await app.inject({ method: 'POST', url: '/v1/generate/batch', payload });
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe(code);
      expect(state.limit).not.toHaveBeenCalled();
      expect(state.addBulk).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('returns a definite failure and credits the admission when getting the queue fails', async () => {
    state.queueUnavailable = true;
    state.limit.mockImplementationOnce(async request => {
      request.user = { email: 'fixture@example.test' };
      request.legacyQuotaWindow = { minuteWindow: 'first', dailyWindow: 'second' };
    });
    state.addBulk = vi.fn();
    vi.mocked(createBatch).mockClear();
    vi.mocked(refundQuota).mockClear();
    const app = Fastify();
    try {
      await app.register(batchRoutes);
      const response = await app.inject({ method: 'POST', url: '/v1/generate/batch', payload: { prompts: ['hi', 'again'] } });
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe('BATCH_UNAVAILABLE');
      expect(createBatch).not.toHaveBeenCalled();
      expect(state.addBulk).not.toHaveBeenCalled();
      expect(refundQuota).toHaveBeenCalledExactlyOnceWith('fixture@example.test', 2,
        { minuteWindow: 'first', dailyWindow: 'second' }, { redisOnly: true });
    } finally {
      state.queueUnavailable = false;
      await app.close();
    }
  });

  it('does not enqueue new jobs while generation is disabled', async () => {
    state.generationEnabled = false;
    state.addBulk = vi.fn(async () => []);
    const app = Fastify();
    try {
      await app.register(batchRoutes);
      const res = await app.inject({ method: 'POST', url: '/v1/generate/batch', payload: { prompts: ['a', 'b'] } });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'GENERATION_DISABLED' });
      expect(state.addBulk).not.toHaveBeenCalled();
    } finally {
      state.generationEnabled = true;
      await app.close();
    }
  });
});
