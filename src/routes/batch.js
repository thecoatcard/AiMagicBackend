import { randomUUID } from 'crypto';
import { getQueue } from '../queue/index.js';
import { withQueueRequestBudget } from '../queue/requestBudget.js';
import { checkBatchRateLimit, refundQuota } from '../middleware/rateLimiter.js';
import { checkGenerationEnabled } from '../middleware/systemChecks.js';
import { claimBatchSubmission, createBatch, markBatchAdmissionAccepted, markBatchNotQueued } from '../db/batches.js';
import { canonicalPayloadHash } from '../db/admissions.js';
import { chargeBatchUsage } from '../db/batchUsageSettlement.js';
import { ALL_SUPPORTED_MODELS, getActiveFallbackModels } from '../redis/modelConfig.js';

const IDEMPOTENCY_TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;
const DEFAULT_BATCH_OUTPUT_TOKENS = 8192;
const MAX_BATCH_OUTPUT_TOKENS = 16384;

function batchReceipt(id, jobIds, admissionStatus) {
  return {
    batch_id: id,
    total: jobIds.length,
    jobs: jobIds.map((job_id, prompt_index) => ({ job_id, request_id: job_id, prompt_index })),
    admission_status: admissionStatus,
    status_url: `/v1/queue/batch/${id}`,
  };
}

async function prepareBatchAdmission(request, reply) {
  const token = request.headers['idempotency-key'];
  if (token === undefined) return checkBatchRateLimit(request, reply, { deferUsage: true });
  if (typeof token !== 'string' || !IDEMPOTENCY_TOKEN.test(token)) {
    return reply.code(400).send({ code: 'INVALID_IDEMPOTENCY_KEY', error: 'Invalid batch submission key' });
  }
  if (!request.user?.email) return reply.code(401).send({ code: 'UNAUTHORIZED', error: 'Account session required' });
}

async function validateBatchInput(request, reply) {
  const { model, prompts } = request.body;
  if (prompts.some(prompt => !prompt.trim())) {
    return reply.code(400).send({ error: 'Batch prompts cannot be blank', code: 'INVALID_REQUEST' });
  }
  if (model !== undefined && !ALL_SUPPORTED_MODELS.includes(model) && !(await getActiveFallbackModels()).includes(model)) {
    return reply.code(400).send({ error: 'Model is not supported', code: 'INVALID_MODEL' });
  }
}

export async function batchRoutes(fastify, { queueTimeoutMs } = {}) {
  fastify.post('/v1/generate/batch', {
    bodyLimit: 5 * 1024 * 1024,
    preHandler: [checkGenerationEnabled, validateBatchInput, prepareBatchAdmission],
    schema: {
      body: {
        type: 'object',
        required: ['prompts'],
        properties: {
          prompts: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
            minItems: 1,
            maxItems: 100,
          },
          model:           { type: 'string' },
          temperature:     { type: 'number', minimum: 0, maximum: 2 },
          maxOutputTokens: { type: 'integer', minimum: 1, maximum: MAX_BATCH_OUTPUT_TOKENS },
        },
      },
    },
  }, async (request, reply) => {
    const { prompts, model, temperature, maxOutputTokens } = request.body;
    const options = { maxOutputTokens: maxOutputTokens ?? DEFAULT_BATCH_OUTPUT_TOKENS };
    if (temperature !== undefined) options.temperature = temperature;

    const batchId = randomUUID();
    const jobIds = prompts.map(() => randomUUID());
    const token = request.headers['idempotency-key'];
    const userEmail = request.user?.email;
    if (token !== undefined) {
      let claim;
      let payloadHash;
      try {
        payloadHash = canonicalPayloadHash({ prompts, ...options, ...(model !== undefined && { model }) });
        claim = await claimBatchSubmission({ token, batchId, jobIds, userEmail, payloadHash });
      } catch {
        return reply.code(503).send({ error: 'Batch admission could not be confirmed. Retry with the same key.', code: 'BATCH_ADMISSION_UNAVAILABLE' });
      }

      if (!claim.created) {
        const record = claim.record;
        if (record.payload_hash !== payloadHash) {
          return reply.code(409).send({ error: 'This key was already used with a different batch', code: 'IDEMPOTENCY_CONFLICT' });
        }
        const status = record.admission_status;
        const receipt = batchReceipt(record.batch_id, record.job_ids, status);
        if (status === 'accepted') return receipt;
        if (status === 'not_queued') return reply.code(409).send({ ...receipt, code: 'BATCH_NOT_QUEUED',
          error: 'The original submission did not enter the queue. Use a new key to submit a new batch.' });
        return reply.code(202).send(receipt);
      }

      try {
        await checkBatchRateLimit(request, reply, { deferUsage: true });
        if (reply.sent) {
          void markBatchNotQueued(batchId).catch(() => {});
          return reply;
        }
      } catch {
        void markBatchNotQueued(batchId).catch(() => {});
        return reply.code(503).send({ ...batchReceipt(batchId, jobIds, 'not_queued'),
          error: 'Batch quota could not be confirmed', code: 'BATCH_UNAVAILABLE' });
      }
    }

    let queue;
    const definitions = prompts.map((prompt, i) => {
      const requestId = jobIds[i];
      return {
        name: `batch-${batchId}-${i}`,
        data: { prompt, ...(model === undefined ? {} : { model }), options, requestId, batchId, prompt_index: i, userEmail,
          ...(request.legacyQuotaWindow && { legacyQuotaWindow: request.legacyQuotaWindow }) },
        // No attempts here: the queue's defaultJobOptions (QUEUE_ATTEMPTS) apply to every job.
        opts: { jobId: requestId },
      };
    });

    // Persist ownership and every planned job ID before Redis can execute work.
    // If addBulk later reports an ambiguous network error, callers can still
    // inspect every ID without deleting jobs that may already be active.
    try {
      queue = getQueue();
      if (token === undefined) await createBatch(batchId, { jobIds, userEmail, total: jobIds.length });
    } catch {
      // No job submission has started, so admission definitely failed.
      void markBatchNotQueued(batchId).catch(() => {});
      // There was no publication. Never decrement Mongo usage without proof
      // that a charge happened. Orphan admission reconciliation is separate.
      await refundQuota(userEmail, prompts.length, request.legacyQuotaWindow, { redisOnly: true }).catch(() => {});
      return reply.code(503).send({ error: 'Batch could not be queued', code: 'BATCH_UNAVAILABLE',
        ...(token !== undefined && batchReceipt(batchId, jobIds, 'not_queued')) });
    }

    try {
      const confirmed = await chargeBatchUsage({ batchId, userEmail, jobIds, definitions });
      if (confirmed !== true) throw new Error('Batch queue intent not confirmed');
    } catch {
      // The debit and durable intention commit together. A lost acknowledgement
      // can already permit recovery to publish; do not refund or open another attempt.
      return reply.code(202).send(batchReceipt(batchId, jobIds, 'unknown'));
    }

    // A timeout or disconnect does not tell us whether Redis received any
    // jobs. Retain metadata and quota rather than deleting or refunding blindly.
    const published = Promise.resolve().then(() => queue.addBulk(definitions)).then(jobs => {
      if (!Array.isArray(jobs) || jobs.length !== definitions.length ||
          !definitions.every((item, index) => jobs[index]?.id === item.opts.jobId)) {
        throw new Error('Queue did not confirm every planned job ID');
      }
      return jobs;
    });
    // A late positive acknowledgment is still useful; a failure does not prove
    // that no jobs were submitted. Neither path repeats the enqueue.
    void published.then(() => markBatchAdmissionAccepted(batchId), () => {}).catch(() => {});
    try {
      await withQueueRequestBudget(() => published, queueTimeoutMs);
    } catch {
      return reply.code(202).send(batchReceipt(batchId, jobIds, 'unknown'));
    }

    return batchReceipt(batchId, jobIds, 'accepted');
  });

}
