import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { redisEvents, getActiveRedisUrl } from '../redis/client.js';

export const QUEUE_NAME = 'gemini-batch';

// The orchestrator already retries internally, so the queue retries at most once.
export const QUEUE_ATTEMPTS = 2;

// BullMQ requires an ioredis instance, NOT a plain { url } object
function makeRedisConnection() {
  const url = getActiveRedisUrl();
  console.info(`[Queue] Connecting to Redis: ${url.split('@').pop()}`);
  return new IORedis(url, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    commandTimeout: 5_000,
    enableReadyCheck: false,
  });
}

let _queue;
let _queueConnection;
let _queueDesired = false;
let _queueLifecycle = Promise.resolve();

export function getQueue() {
  _queueDesired = true;
  if (!_queue) {
    _queueConnection = makeRedisConnection();
    _queue = new Queue(QUEUE_NAME, {
      connection: _queueConnection,
      defaultJobOptions: {
        attempts: QUEUE_ATTEMPTS,
        backoff: { type: 'jitter' },
        removeOnComplete: { 
          age: 1800, // keep for 30 minutes
          count: 1000 
        },
        removeOnFail: { 
          age: 86400, // keep for 24 hours
          count: 500 
        },
      },
    });
    _queue.on('error', err => {
      console.error('[Queue] BullMQ error:', err);
    });
  }
  return _queue;
}

async function closeQueueNow() {
  if (_queue) {
    const queue = _queue;
    const connection = _queueConnection;
    _queue = null;
    _queueConnection = null;
    let closeError;
    try {
      await queue.close();
    } catch (err) {
      closeError = err;
    } finally {
      if (connection) await connection.quit().catch(() => connection.disconnect());
    }
    if (closeError) throw closeError;
  }
}

export function closeQueue() {
  _queueDesired = false;
  _queueLifecycle = _queueLifecycle.then(closeQueueNow, closeQueueNow);
  return _queueLifecycle;
}

// Re-initialize queue on redis failover
redisEvents.on('failover', async () => {
  console.info('[Queue] Resetting queue due to Redis failover...');
  const shouldRestart = _queueDesired;
  const reset = async () => {
    await closeQueueNow();
    if (shouldRestart && _queueDesired) getQueue();
  };
  // A prior rejected close must not suppress later failover work.
  _queueLifecycle = _queueLifecycle.then(reset, reset);
  await _queueLifecycle.catch(err => {
    console.error('[Queue] Failover reset failed:', err);
  });
});
