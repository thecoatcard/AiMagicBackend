import { randomUUID } from 'crypto';
import { getQueue } from '../queue/index.js';
import { checkBatchRateLimit, refundQuota } from '../middleware/rateLimiter.js';
import { checkGenerationEnabled } from '../middleware/systemChecks.js';
import { createBatch } from '../db/batches.js';

export async function batchRoutes(fastify) {
  fastify.post('/v1/generate/batch', {
    bodyLimit: 5 * 1024 * 1024,
    preHandler: [checkGenerationEnabled, checkBatchRateLimit],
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
          maxOutputTokens: { type: 'integer', minimum: 1 },
        },
      },
    },
  }, async (request, reply) => {
    const { prompts, model, temperature, maxOutputTokens } = request.body;
    const options = {};
    if (temperature !== undefined) options.temperature = temperature;
    if (maxOutputTokens !== undefined) options.maxOutputTokens = maxOutputTokens;

    const batchId = randomUUID();
    const queue = getQueue();

    const definitions = prompts.map((prompt, i) => {
      const requestId = randomUUID();
      return {
        name: `batch-${batchId}-${i}`,
        data: { prompt, model, options, requestId, batchId, prompt_index: i, userEmail: request.user?.email },
        // No attempts here: the queue's defaultJobOptions (QUEUE_ATTEMPTS) apply to every job.
        opts: { jobId: requestId },
      };
    });

    const results = definitions.map((definition, i) => ({
      job_id: definition.opts.jobId,
      request_id: definition.data.requestId,
      prompt_index: i,
    }));

    // Persist ownership and every planned job ID before Redis can execute work.
    // If addBulk later reports an ambiguous network error, callers can still
    // inspect every ID without deleting jobs that may already be active.
    try {
      await createBatch(batchId, {
        jobIds: results.map(j => j.job_id),
        userEmail: request.user?.email,
        total: results.length
      });
    } catch (err) {
      // Redis has not been called, so the admission definitely failed.
      await refundQuota(request.user?.email, prompts.length);
      throw err;
    }

    // BullMQ runs addBulk atomically inside Redis. A client-side rejection can
    // still be ambiguous if Redis committed before the connection dropped, so
    // retain metadata and quota rather than deleting or refunding blindly.
    try {
      await queue.addBulk(definitions);
    } catch {
      reply.status(202);
      return {
        batch_id: batchId,
        total: results.length,
        jobs: results,
        admission_status: 'unknown',
        status_url: `/v1/queue/batch/${batchId}`,
      };
    }

    return {
      batch_id: batchId,
      total: results.length,
      jobs: results,
      status_url: `/v1/queue/batch/${batchId}`,
    };
  });

}
