import { Worker, UnrecoverableError } from 'bullmq';
import IORedis from 'ioredis';
import { config } from '../config.js';
import { runGenerate } from '../services/orchestrator.js';
import { QUEUE_NAME } from './index.js';
import { notifyAdminWorkerFailure } from '../services/notifications.js';
import { queueWaitDuration } from '../metrics/index.js';
import { batchBacklogShadow } from '../gateway/batchBacklogShadow.js';
import { batchRetryShadow, classifyBatchRetryOutcome } from '../gateway/batchRetryShadow.js';
import { peakCapacityShadow } from '../gateway/peakCapacityShadow.js';
import { redisEvents, getActiveRedisUrl } from '../redis/client.js';
import { runBatchExecutionOnce } from './batchExecution.js';
import { CREDENTIALS_UNAVAILABLE_CODE } from '../credentials/credentialFailure.js';

// Failures a queue-level retry cannot fix (the orchestrator already retried).
export const NON_RETRYABLE_CODES = new Set([
  'NO_MODELS',
  'NO_IMAGE_MODELS',
  'POOL_EXHAUSTED',
  'NO_KEYS',
  'RETRIES_EXHAUSTED',
  'DEADLINE_EXCEEDED',
  'EMPTY_RESPONSE',
  CREDENTIALS_UNAVAILABLE_CODE,
]);

function makeRedisConnection() {
  const url = getActiveRedisUrl();
  console.info(`[Worker] Connecting to Redis: ${url.split('@').pop()}`);
  return new IORedis(url, {
    maxRetriesPerRequest: null, // required by BullMQ
    enableReadyCheck: false,
  });
}

let _worker;
let _workerConnection;
let _currentConcurrency = 5;
let _workerDesired = false;
let _workerLifecycle = Promise.resolve();

export function startWorker(concurrency = 5, { batchShadow = config.gatewayDecisionShadowEnabled ? batchBacklogShadow : null,
  retryShadow = config.gatewayDecisionShadowEnabled ? batchRetryShadow : null,
  peakShadow = config.gatewayDecisionShadowEnabled ? peakCapacityShadow : null } = {}) {
  _currentConcurrency = concurrency;
  _workerDesired = true;
  if (_worker) return _worker;

  _workerConnection = makeRedisConnection();
  _worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      // BullMQ records starts separately from completed attempts. A job that
      // stalled on its first run has another start but may still have made no attempts.
      const firstStart = Number.isSafeInteger(job.attemptsStarted) && job.attemptsStarted > 0
        ? job.attemptsStarted === 1 : job.attemptsMade === 0;
      const waitTime = Date.now() - job.timestamp;
      const validFirstWait = firstStart && Number.isSafeInteger(job.timestamp) && job.timestamp >= 0 && waitTime >= 0;
      try { if (validFirstWait) queueWaitDuration.observe(waitTime); }
      catch { /* Metrics never change a worker result. */ }

      const { prompt, model, options, requestId, userEmail } = job.data;
      let shadowWindow;
      try { if (batchShadow && job.data.batchId && validFirstWait) shadowWindow = batchShadow.started(waitTime); }
      catch { /* Shadow observations never fail a job. */ }
      try { if (job.data.batchId && validFirstWait) peakShadow?.batchWait(waitTime); }
      catch { /* Capacity shadow observations never change a batch result. */ }
      function observeBatchResult(result) {
        try { if (retryShadow && job.data.batchId) retryShadow.observe({ attemptsMade: job.attemptsMade,
          allowedAttempts: job.opts?.attempts ?? 1, outcome: classifyBatchRetryOutcome(result) }); }
        catch { /* Shadow observations never change a worker result. */ }
      }
      const dispatch = () => runGenerate({ prompt, model, options, requestId, userEmail,
        ...(shadowWindow !== undefined && { observeFirstProviderStatus(status) { batchShadow.firstProviderStatus(status, shadowWindow); } }),
      });
      let result;
      try {
        result = job.data.batchId
          ? await runBatchExecutionOnce(job, dispatch, { confirmedFailures: NON_RETRYABLE_CODES })
          : await dispatch();
      } catch (error) {
        observeBatchResult(error?.code === 'BATCH_PROVIDER_FAILED' ? { error: 'Confirmed batch failure' } : null);
        throw error;
      }
      observeBatchResult(result);

      if (result.error) {
        if (NON_RETRYABLE_CODES.has(result.code) || (result.httpStatus >= 400 && result.httpStatus < 500)) {
          throw new UnrecoverableError(result.error);
        }
        throw new Error(result.error);
      }
      return result;
    },
    {
      connection: _workerConnection,
      concurrency,
      limiter: {
        max: concurrency,
        duration: 1000,
      },
      settings: {
        backoffStrategy: (attemptsMade, type) => {
          if (type === 'jitter') {
            // Cap exponential backoff at 30s to prevent runaway delays.
            // Orchestrator already retries internally; queue-level backoff
            // beyond 30s adds no value and starves throughput.
            const delay = Math.min(Math.pow(2, attemptsMade - 1) * 1000, 30000);
            const jitter = Math.floor(Math.random() * 1000);
            return delay + jitter;
          }
          throw new Error(`Unknown backoff strategy: ${type}`);
        },
      },
    }
  );

  _worker.on('completed', (job) => {
    console.info(`[worker] job ${job.id} completed (model: ${job.returnvalue?.model})`);
  });

  _worker.on('error', err => {
    console.error('[Worker] BullMQ error:', err);
  });

  _worker.on('failed', (job, err) => {
    console.error(`[worker] job ${job?.id} failed: ${err.message}`);
    if (!job) return;

    const isTerminal = err instanceof UnrecoverableError
      || job.attemptsMade >= (job.opts?.attempts ?? 1);

    if (isTerminal) {
      notifyAdminWorkerFailure({
        jobId:    String(job.id),
        error:    err.message,
        attempts: job.attemptsMade,
      });

      // Compensation is durable; the worker event never settles quota.

    }
  });

  return _worker;
}

/**
 * Perform a graceful shutdown of the worker.
 * Returns a promise that resolves when active jobs are finished and connections closed.
 */
async function stopWorkerNow() {
  if (_worker) {
    console.info('[worker] shutting down gracefully...');
    const worker = _worker;
    const connection = _workerConnection;
    _worker = null;
    _workerConnection = null;
    let closeError;
    try {
      await worker.close();
    } catch (err) {
      closeError = err;
    } finally {
      if (connection) await connection.quit().catch(() => {});
    }
    console.info('[worker] shut down complete');
    if (closeError) throw closeError;
  }
}

export function stopWorker() {
  _workerDesired = false;
  _workerLifecycle = _workerLifecycle.then(stopWorkerNow, stopWorkerNow);
  return _workerLifecycle;
}

// Re-initialize worker on redis failover
redisEvents.on('failover', async () => {
  console.info('[Worker] Resetting worker due to Redis failover...');
  const shouldRestart = _workerDesired;
  const reset = async () => {
    await stopWorkerNow();
    if (shouldRestart && _workerDesired) startWorker(_currentConcurrency);
  };
  // A prior rejected close must not suppress later failover work.
  _workerLifecycle = _workerLifecycle.then(reset, reset);
  await _workerLifecycle.catch(err => {
    console.error('[Worker] Failover reset failed:', err);
  });
});
