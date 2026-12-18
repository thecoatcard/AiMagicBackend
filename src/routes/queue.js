import { getQueue } from '../queue/index.js';
import { getBatch, markBatchAdmissionAccepted } from '../db/batches.js';
import { readBatchExecutionReceipts, readBatchExecutionResult } from '../db/batchExecutionReceipts.js';
import { readBatchQueueIntent } from '../db/batchQueueIntent.js';
import * as queueOperationStore from '../db/queueOperations.js';
import { QUEUE_OPERATION_ID, QUEUE_OPERATION_KEY, runQueueOperation, summarizeQueueOperation } from '../queue/bulkOperations.js';
import { withQueueRequestBudget } from '../queue/requestBudget.js';

const BATCH_CHUNK_SIZE = 50;
const RESULT_READ_CHUNK = 5;
const MAX_RESULT_PAGE_BYTES = 512 * 1024;
const RESULT_CHUNK_BYTES = 48 * 1024;

const QUEUE_PAUSE_PROBE_TIMEOUT_MS = 500;

async function readQueuePauseState(queue) {
  if (typeof queue.isPaused !== 'function') return undefined;
  let timer;
  try {
    const paused = await Promise.race([
      queue.isPaused(),
      new Promise(resolve => { timer = setTimeout(resolve, QUEUE_PAUSE_PROBE_TIMEOUT_MS); }),
    ]);
    return typeof paused === 'boolean' ? paused : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function queueRoutes(fastify, { bulkQueue = getQueue, bulkStore = queueOperationStore, bulkTimeoutMs } = {}) {
  const receipt = (reply, record) => {
    const summary = summarizeQueueOperation(record);
    return reply.header('Cache-Control', 'no-store').code(summary.state === 'running' ? 202 : 200).send(summary);
  };
  const limitSchema = (fallback) => ({ schema: { querystring: { type: 'object', properties: {
    limit: { type: 'integer', minimum: 1, maximum: 1000, default: fallback },
  } } } });
  const mutate = action => async (request, reply) => {
    const actor = request.user?.email?.toLowerCase();
    const key = request.headers['idempotency-key'];
    if (!actor) return reply.code(401).send({ code: 'UNAUTHORIZED', error: 'Owner session required' });
    if (key !== undefined && (typeof key !== 'string' || !QUEUE_OPERATION_KEY.test(key))) {
      return reply.code(400).send({ code: 'INVALID_IDEMPOTENCY_KEY', error: 'Invalid queue operation key' });
    }
    try {
      const result = await runQueueOperation({ action, actor, key, limit: request.query.limit,
        getQueue: bulkQueue, store: bulkStore, timeoutMs: bulkTimeoutMs });
      if (result.conflict) return reply.code(409).send({ code: 'IDEMPOTENCY_CONFLICT', error: 'Queue operation key already used' });
      return receipt(reply, result.record);
    } catch {
      return reply.code(503).send({ code: 'QUEUE_OPERATION_UNAVAILABLE', error: 'Queue operation could not be confirmed' });
    }
  };
  // GET /v1/queue/status — queue health and counts
  fastify.get('/v1/queue/status', async () => {
    const queue = getQueue();
    const counts = await queue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed', 'paused');
    const paused = await readQueuePauseState(queue);
    return {
      queue: queue.name,
      counts,
      ...(paused === undefined ? {} : { paused }),
    };
  });

  fastify.post('/v1/queue/retry', limitSchema(200), mutate('retry_failed'));

  fastify.get('/v1/queue/operations/:id', async (request, reply) => {
    const actor = request.user?.email?.toLowerCase();
    const { id } = request.params;
    if (!actor || !QUEUE_OPERATION_ID.test(id)) {
      return reply.code(404).send({ code: 'NOT_FOUND', error: 'Queue operation not found' });
    }
    try {
      const record = await bulkStore.readQueueOperation(id, actor);
      if (!record) return reply.code(404).send({ code: 'NOT_FOUND', error: 'Queue operation not found' });
      return receipt(reply, record);
    } catch {
      return reply.code(503).send({ code: 'QUEUE_OPERATION_UNAVAILABLE', error: 'Queue operation could not be read' });
    }
  });

  // POST /v1/queue/pause — pause the queue (stops workers picking up new jobs)
  fastify.post('/v1/queue/pause', async () => {
    await getQueue().pause();
    return { paused: true };
  });

  // POST /v1/queue/resume — resume the queue
  fastify.post('/v1/queue/resume', async () => {
    await getQueue().resume();
    return { paused: false };
  });

  fastify.delete('/v1/queue/failed', limitSchema(1000), mutate('drain_failed'));
  fastify.delete('/v1/queue/completed', limitSchema(1000), mutate('drain_completed'));

  // POST /v1/queue/jobs/:jobId/retry — retry a single job by id
  fastify.post('/v1/queue/jobs/:jobId/retry', async (request, reply) => {
    const queue = bulkQueue();
    const job = await queue.getJob(request.params.jobId);
    if (!job) {
      reply.status(404);
      return { error: 'Job not found', jobId: request.params.jobId };
    }
    if (job.data?.batchId) {
      return reply.code(409).send({
        retried: false, jobId: job.id, code: 'BATCH_RETRY_REQUIRES_NEW_SUBMISSION',
        error: 'This batch job keeps its original execution and quota receipt. Submit a new batch to run it again.',
      });
    }
    await job.retry();
    return { retried: true, jobId: job.id };
  });
}

export async function batchStatusRoutes(fastify, { queueTimeoutMs, getStatusQueue = getQueue } = {}) {
  // GET /v1/queue/batch/:batchId — status of a caller-owned batch
  fastify.get('/v1/queue/batch/:batchId', { schema: {
    querystring: { type: 'object', properties: {
      results_offset: { type: 'integer', minimum: 0, maximum: 100, default: 0 },
      results_limit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
    } },
  } }, async (request, reply) => {
    const { batchId } = request.params;

    let batch;
    try {
      // Validate ownership / exists in MongoDB
      batch = await getBatch(batchId, request.user?.email, request.user?.role === 'owner');
    } catch (err) {
      if (err.code === 'FORBIDDEN') {
        reply.status(403);
        return { error: 'Forbidden', code: 'FORBIDDEN' };
      }
      throw err;
    }

    if (!batch) {
      reply.status(404);
      return { error: 'Batch not found', batch_id: batchId };
    }

    if (batch.admission_status === 'not_queued') {
      return { batch_id: batchId, total: batch.total, completed: 0, failed: 0, unavailable: 0, pending: 0,
        admission_status: 'not_queued', not_queued: batch.total,
        jobs: batch.job_ids.map((job_id, prompt_index) => ({ job_id, prompt_index, state: 'not_queued' })) };
    }

    let jobs, nextOffset;
    try {
      ({ jobs, nextOffset } = await withQueueRequestBudget(signal => readBatchJobs(
        queueForStatus(getStatusQueue), batch, signal, request.query.results_offset, request.query.results_limit,
      ), queueTimeoutMs));
    } catch {
      return reply.code(503).send({ error: 'Batch status temporarily unavailable', code: 'BATCH_STATUS_UNAVAILABLE' });
    }

    let admissionStatus = batch.admission_status;
    if (admissionStatus === 'unknown' && jobs.length === batch.total && jobs.length > 0 &&
        new Set(batch.job_ids).size === jobs.length && jobs.every(job => job.observed)) {
      admissionStatus = 'accepted';
      void markBatchAdmissionAccepted(batchId).catch(() => {});
    }
    const unconfirmed = jobs.filter(job => job.code === 'BATCH_ADMISSION_UNCONFIRMED').length;
    const done = jobs.filter(j => j.state === 'completed').length;
    const failed = jobs.filter(j => j.state === 'failed').length;
    const unavailable = jobs.filter(j => j.state === 'deleted' || j.state === 'unknown').length;

    return {
      batch_id: batchId,
      total: batch.total,
      completed: done,
      failed,
      unavailable,
      pending: Math.max(0, batch.total - done - failed - unavailable),
      ...(admissionStatus && { admission_status: admissionStatus }),
      ...(admissionStatus === 'unknown' && {
        admission_unconfirmed_jobs: unconfirmed,
        admission_message: 'Delivery of all batch jobs has not been confirmed. Keep this batch ID and check its status before resubmitting.',
      }),
      ...(nextOffset !== null && { results_next_offset: nextOffset }),
      jobs: jobs.map(({ observed: _observed, ...job }) => job),
    };
  });

  fastify.get('/v1/queue/batch/:batchId/results/:jobId', { schema: {
    querystring: { type: 'object', properties: { offset: { type: 'integer', minimum: 0, default: 0 } } },
  } }, async (request, reply) => {
    const { batchId, jobId } = request.params;
    let batch;
    try {
      batch = await getBatch(batchId, request.user?.email, request.user?.role === 'owner');
    } catch (error) {
      if (error.code === 'FORBIDDEN') return reply.code(403).send({ code: 'FORBIDDEN', error: 'Forbidden' });
      throw error;
    }
    if (!batch?.job_ids.includes(jobId)) return reply.code(404).send({ code: 'NOT_FOUND', error: 'Batch result not found' });
    const index = batch.job_ids.indexOf(jobId);
    try {
      const result = await withQueueRequestBudget(async signal => readBatchJob(
        queueForStatus(getStatusQueue), batch, index, signal, true, await batchFacts(batch),
      ), queueTimeoutMs);
      if (result.state !== 'completed' || result.result == null) {
        return reply.code(409).send({ code: 'BATCH_JOB_RESULT_UNAVAILABLE', error: 'Job result is not available.' });
      }
      const data = Buffer.from(JSON.stringify(result.result), 'utf8');
      const offset = request.query.offset;
      if (offset >= data.length) return reply.code(416).send({ code: 'INVALID_RESULT_OFFSET', error: 'Offset is outside the result.' });
      const end = Math.min(data.length, offset + RESULT_CHUNK_BYTES);
      return reply.header('Cache-Control', 'private, no-store').send({
        batch_id: batchId, job_id: jobId, offset, total_bytes: data.length,
        chunk_base64: data.subarray(offset, end).toString('base64'),
        ...(end < data.length && { next_offset: end }),
      });
    } catch {
      return reply.code(503).send({ code: 'BATCH_STATUS_UNAVAILABLE', error: 'Batch result temporarily unavailable' });
    }
  });
}

function queueForStatus(getStatusQueue) {
  try { return getStatusQueue(); } catch { return null; }
}

async function batchFacts(batch) {
  if (!batch.user_email || !batch.batch_id) return { executions: new Map(), intent: null };
  const [executions, intent] = await Promise.all([
    readBatchExecutionReceipts(batch.user_email, batch.batch_id, batch.job_ids),
    readBatchQueueIntent(batch.batch_id, batch.user_email),
  ]);
  return { executions, intent };
}

async function readBatchJobs(queue, batch, signal, start, limit) {
  const facts = await batchFacts(batch);
  const jobs = [];
  const end = start + limit;
  let remaining = MAX_RESULT_PAGE_BYTES;
  let closedPage = false;
  let nextOffset = null;
  for (let index = 0; index < batch.job_ids.length;) {
    signal.throwIfAborted();
    // Read bounded groups of outputs; state-only rows use BullMQ's light
    // command without fetching the stored output.
    const beforePage = index < start;
    const withOutput = !beforePage && index < end && !closedPage;
    const step = beforePage ? Math.min(BATCH_CHUNK_SIZE, start - index)
      : withOutput ? Math.min(RESULT_READ_CHUNK, end - index) : BATCH_CHUNK_SIZE;
    const stop = Math.min(index + step, batch.job_ids.length);
    const group = await Promise.all(Array.from({ length: stop - index }, (_, offset) =>
      readBatchJob(queue, batch, index + offset, signal, withOutput, facts)));
    for (let offset = 0; offset < group.length; offset++) {
      const item = group[offset];
      const position = index + offset;
      if (item.result != null) {
        const size = Buffer.byteLength(JSON.stringify(item.result), 'utf8');
        if (size > MAX_RESULT_PAGE_BYTES) {
          delete item.result;
          item.result_status = 'separate';
          item.result_url = batchResultUrl(batch.batch_id, item.job_id);
        } else if (closedPage || size > remaining) {
          delete item.result;
          closedPage = true;
          item.result_status = 'paged';
          nextOffset ??= position;
        } else {
          remaining -= size;
        }
      } else if (item.state === 'completed' && !item.result_status) {
        item.result_status = 'paged';
        if (position >= start) nextOffset ??= position;
      }
      jobs.push(item);
    }
    index = stop;
  }
  return { jobs, nextOffset };
}

function batchResultUrl(batchId, jobId) {
  return '/v1/queue/batch/' + encodeURIComponent(batchId) + '/results/' + encodeURIComponent(jobId);
}

async function readBatchJob(queue, batch, index, signal, withOutput, facts) {
  const jobId = batch.job_ids[index];
  const durable = facts.executions.get(jobId);
  if (durable?.state === 'failed') return batchJobReceipt(jobId, index, 'failed');
  try {
    if (!queue) throw new Error('Batch queue temporarily unavailable');
    const live = await readLiveBatchJob(queue, batch, index, signal, withOutput);
    if (live.state !== 'deleted' && live.state !== 'unknown') return live;
    if (!durable && facts.intent?.state !== 'pending') return live;
  } catch (err) {
    if (!durable && facts.intent?.state !== 'pending') throw err;
  }
  if (durable?.state === 'succeeded' || (durable?.state === 'dispatching' && withOutput)) {
    const result = withOutput ? await readBatchExecutionResult(durable) : null;
    if (result != null) return { ...batchJobReceipt(jobId, index, 'completed'), result };
    if (durable.state === 'succeeded') return { ...batchJobReceipt(jobId, index, 'completed'),
      ...(withOutput && { result_status: 'expired' }) };
  }
  if (durable) return { job_id: jobId, prompt_index: index, state: 'unknown', observed: true,
    code: 'BATCH_EXECUTION_UNCONFIRMED', error: 'The earlier execution outcome could not be confirmed.' };
  return { job_id: jobId, prompt_index: index, state: 'waiting', observed: false,
    code: 'BATCH_QUEUE_RECOVERING', error: 'This durably recorded job is waiting for the queue to recover.' };
}

async function readLiveBatchJob(queue, batch, index, signal, withOutput) {
  const jobId = batch.job_ids[index];
  if (!withOutput && typeof queue.getJobState === 'function') {
    const state = await queue.getJobState(jobId);
    signal.throwIfAborted();
    if (state && state !== 'unknown') return batchJobReceipt(jobId, index, state);
  }
  const job = await queue.getJob(jobId);
  signal.throwIfAborted();
  if (!job) {
    if (batch.admission_status === 'unknown') {
      return { job_id: jobId, prompt_index: index, state: 'unknown',
        code: 'BATCH_ADMISSION_UNCONFIRMED', error: 'This job has not yet been confirmed in the queue.' };
    }
    return { job_id: jobId, prompt_index: index, state: 'deleted', error: 'Job result expired' };
  }
  const state = await job.getState();
  signal.throwIfAborted();
  const promptIndex = job.data?.prompt_index ?? index;
  const receipt = batchJobReceipt(jobId, promptIndex, state);
  if (state !== 'completed' || !withOutput) return receipt;
  const result = job.returnvalue;
  if (result != null) return { ...receipt, result };

  // Redis can publish completion after the earlier getJob snapshot.
  const fresh = await queue.getJob(jobId);
  signal.throwIfAborted();
  if (!fresh || fresh.returnvalue == null || await fresh.getState() !== 'completed') {
    return { ...receipt, state: 'unknown', code: 'BATCH_JOB_RESULT_UNAVAILABLE', error: 'Job result is unavailable.' };
  }
  return { ...receipt, result: fresh.returnvalue };
}

function batchJobReceipt(jobId, index, state) {
  return {
    job_id: jobId, prompt_index: index, state, observed: true,
    ...(state === 'failed' && { code: 'BATCH_JOB_FAILED', error: 'This batch job could not be completed.' }),
  };
}
