// Background worker: reads persist jobs from the Redis stream and writes them to MongoDB.
// Every write is idempotent (keyed by request_id and attempt id), so a job can be replayed safely.
import { hostname } from 'node:os';
import { getDb } from '../../db/client.js';
import { appendGatewayUsageEvent } from '../../db/gatewayUsageEvents.js';
import { getRedis } from '../../redis/client.js';
import { PERSIST_DEAD_STREAM, PERSIST_STREAM } from './fastStore.js';

const GROUP = 'gateway-persist';
const BATCH = 20;
const BLOCK_MS = 2_000;
const RECLAIM_IDLE_MS = 60_000;
const RECLAIM_EVERY_MS = 30_000;
const MAX_DELIVERIES = 5;

// The job carries usage in its stored form (snake_case). The event writer takes the input form (camelCase).
export function toInputUsage(usage) {
  if (!usage) return null;
  const input = { source: usage.source };
  for (const [key, value] of Object.entries(usage)) {
    if (key !== 'source') input[key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
  }
  return input;
}

/** Writes one job to MongoDB. Safe to run again for the same job. */
export async function persistJob(job, { db } = {}) {
  const database = db ?? await getDb();
  const created = new Date(job.created_at);
  const finished = new Date(job.finished_at);
  await database.collection('gateway_requests').updateOne(
    { request_id: job.request_id },
    {
      $setOnInsert: {
        request_id: job.request_id,
        account_email: job.account_email,
        installation_id: job.installation_id,
        product: job.product,
        operation: job.operation,
        idempotency_key: job.idempotency_key,
        payload_hash: job.payload_hash,
        created_at: created,
      },
      $set: { state: job.state, updated_at: finished },
    },
    { upsert: true },
  );
  await Promise.all(job.attempts.map(async attempt => {
    await database.collection('gateway_provider_attempts').updateOne(
      { request_id: job.request_id, attempt_number: attempt.attempt_number },
      {
        $setOnInsert: {
          attempt_id: attempt.attempt_id,
          request_id: job.request_id,
          attempt_number: attempt.attempt_number,
          credential_id: attempt.credential_id,
          created_at: new Date(attempt.started_at),
        },
        $set: { state: attempt.status, updated_at: finished, finished_at: finished },
      },
      { upsert: true },
    );
    const event = await appendGatewayUsageEvent({
      attemptId: attempt.attempt_id,
      requestId: job.request_id,
      credentialId: attempt.credential_id,
      accountEmail: job.account_email,
      product: job.product,
      operation: job.operation,
      status: attempt.status,
      occurredAt: finished,
      latencyMs: attempt.latency_ms,
      retries: attempt.retries,
      ...(attempt.retry_planned && { retryPlanned: true }),
      usage: toInputUsage(attempt.usage),
    });
    if (event.status === 'conflict') console.warn('[gateway] persist usage event conflict', { requestId: job.request_id });
  }));
}

/** Stream length and unacknowledged entries, for health checks. Never throws. */
export async function getPersistBacklog() {
  try {
    const redis = getRedis();
    const [length, pending] = await Promise.all([
      redis.xlen(PERSIST_STREAM),
      redis.xpending(PERSIST_STREAM, GROUP).catch(() => [0]),
    ]);
    return { length, pending: Number(pending?.[0] ?? 0) };
  } catch {
    return { length: null, pending: null };
  }
}

/**
 * Starts the worker loop on its own Redis connection (a blocking read must not share the request connection).
 * Returns a function that stops it and waits for the current batch.
 */
export function startFastPersistWorker({ log = console, persist = persistJob } = {}) {
  const consumer = `${hostname()}-${process.pid}`;
  let stopped = false;
  let connection = null;
  let lastReclaim = 0;

  const open = () => (connection = getRedis().duplicate());

  async function ensureGroup(redis) {
    try { await redis.xgroup('CREATE', PERSIST_STREAM, GROUP, '0', 'MKSTREAM'); }
    catch (error) { if (!String(error?.message).includes('BUSYGROUP')) throw error; }
  }

  async function handle(redis, id, fields) {
    let job;
    try { job = JSON.parse(fields[fields.indexOf('job') + 1]); } catch { job = null; }
    try {
      if (!job) throw new Error('Unreadable persist job');
      await persist(job);
    } catch (error) {
      // Leave it pending. It is retried after the idle time, then moved to the dead stream.
      const [entry] = await redis.xpending(PERSIST_STREAM, GROUP, id, id, 1).catch(() => []);
      const deliveries = Number(entry?.[3] ?? 1);
      if (!job || deliveries >= MAX_DELIVERIES) {
        await redis.multi()
          .xadd(PERSIST_DEAD_STREAM, 'MAXLEN', '~', 10_000, '*', 'id', id, 'error', String(error?.message).slice(0, 300),
            'job', fields[fields.indexOf('job') + 1] ?? '')
          .xack(PERSIST_STREAM, GROUP, id).xdel(PERSIST_STREAM, id).exec();
        log.error?.('[gateway] persist job moved to the dead stream', { id });
      } else {
        log.warn?.('[gateway] persist job failed, will retry', { id, deliveries });
      }
      return;
    }
    await redis.multi().xack(PERSIST_STREAM, GROUP, id).xdel(PERSIST_STREAM, id).exec();
  }

  async function readBatch(redis, from) {
    const reply = await redis.xreadgroup('GROUP', GROUP, consumer, 'COUNT', BATCH,
      ...(from === '>' ? ['BLOCK', BLOCK_MS] : []), 'STREAMS', PERSIST_STREAM, from);
    const entries = reply?.[0]?.[1] ?? [];
    for (const [id, fields] of entries) await handle(redis, id, fields);
    return entries.length;
  }

  async function reclaim(redis) {
    lastReclaim = Date.now();
    const reply = await redis.xautoclaim(PERSIST_STREAM, GROUP, consumer, RECLAIM_IDLE_MS, '0-0', 'COUNT', BATCH);
    for (const [id, fields] of reply?.[1] ?? []) if (fields) await handle(redis, id, fields);
  }

  const loop = (async () => {
    while (!stopped) {
      try {
        const redis = connection ?? open();
        await ensureGroup(redis);
        // Entries this consumer read before a restart come first, then new ones.
        if (!stopped) await readBatch(redis, '0');
        while (!stopped) {
          if (Date.now() - lastReclaim > RECLAIM_EVERY_MS) await reclaim(redis);
          await readBatch(redis, '>');
        }
      } catch (error) {
        if (stopped) break;
        log.warn?.('[gateway] persist worker error', { message: error?.message });
        connection?.disconnect();
        connection = null;
        await new Promise(resolve => setTimeout(resolve, 2_000));
      }
    }
  })();

  return async function stop() {
    stopped = true;
    connection?.disconnect();
    await loop.catch(() => {});
  };
}
