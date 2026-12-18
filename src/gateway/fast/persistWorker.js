// Background worker: reads persist jobs from the Redis stream and writes them to MongoDB.
// Every write is idempotent (keyed by request_id and attempt id), so a job can be replayed safely.
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { getDb } from '../../db/client.js';
import { config } from '../../config.js';
import { persistPressureShadow } from '../persistPressureShadow.js';
import { confirmedDeadLetterCategory, deadLetterShadow } from '../deadLetterShadow.js';
import { readPersistAge, usageFreshnessShadow } from '../usageFreshnessShadow.js';
import { buildGatewayUsageEvent } from '../../db/gatewayUsageEvents.js';
import { getRedis, redisEvents } from '../../redis/client.js';
import { PERSIST_DEAD_STREAM, PERSIST_STREAM } from './fastStore.js';
import { runScript } from '../../redis/scripts.js';

const GROUP = 'gateway-persist';
const BATCH = 100;
const BLOCK_MS = 2_000;
const RECLAIM_IDLE_MS = 60_000;
const RECLAIM_EVERY_MS = 30_000;
const MAX_DELIVERIES = 5;

// Unlike MULTI, a failed XADD in this script stops before ACK/deletion.
// Check pending first so a repeated call after an uncertain reply cannot add another copy.
const DEAD_LETTER_LUA = `
  local pending = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1)
  if #pending == 0 then return 0 end
  local copy = redis.call('XADD', KEYS[2], 'MAXLEN', '~', 10000, '*',
    'id', ARGV[2], 'error', ARGV[3], 'job', ARGV[4])
  redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
  redis.call('XDEL', KEYS[1], ARGV[2])
  return copy
`;

// The job carries usage in its stored form (snake_case). The event writer takes the input form (camelCase).
export function toInputUsage(usage) {
  if (!usage) return null;
  const input = { source: usage.source };
  for (const [key, value] of Object.entries(usage)) {
    if (key !== 'source') input[key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
  }
  return input;
}

// One place that turns a job into its gateway_requests upsert, so fields added later stay in one spot.
function quotaFields(job, created, finished) {
  const { quota } = job;
  if (!quota) return { onInsert: {}, set: {} };
  const quotaExpiresAt = new Date(created.getTime() + quota.quota_ttl_seconds * 1000);
  const leaseExpiresAt = new Date(created.getTime() + quota.lease_ttl_seconds * 1000);
  return {
    onInsert: {
      quota_units: quota.units,
      ...(quota.shared_account_quota && { quota_shared_account: true }),
      ...(quota.shared_account_bucket !== undefined && { quota_shared_account_bucket: quota.shared_account_bucket }),
      quota_lease_token: quota.lease_token,
      quota_reserved_at: created,
      quota_expires_at: quotaExpiresAt,
      quota_lease_expires_at: leaseExpiresAt,
      quota_retain_until: new Date(Math.max(quotaExpiresAt.getTime(), leaseExpiresAt.getTime())),
    },
    // Record explicit releases so recovery keeps the quota charge without reviving the lease.
    set: job.state !== 'UNRESOLVED' || job.quota_released === true ? { quota_released_at: finished } : {},
  };
}

function requestOperation(job) {
  const created = new Date(job.created_at);
  const finished = new Date(job.finished_at);
  const quota = quotaFields(job, created, finished);
  return {
    updateOne: {
      filter: { request_id: job.request_id },
      update: {
        $setOnInsert: {
          request_id: job.request_id,
          account_email: job.account_email,
          ...(job.api_key_id && { api_key_id: job.api_key_id }),
          installation_id: job.installation_id,
          product: job.product,
          operation: job.operation,
          idempotency_key: job.idempotency_key,
          payload_hash: job.payload_hash,
          created_at: created,
          ...quota.onInsert,
        },
        $set: { state: job.state, updated_at: finished, ...quota.set },
      },
      upsert: true,
    },
  };
}

function attemptOperation(job, attempt) {
  const finished = new Date(job.finished_at);
  return {
    updateOne: {
      filter: { request_id: job.request_id, attempt_number: attempt.attempt_number },
      update: {
        $setOnInsert: {
          attempt_id: attempt.attempt_id,
          request_id: job.request_id,
          attempt_number: attempt.attempt_number,
          credential_id: attempt.credential_id,
          created_at: new Date(attempt.started_at),
        },
        $set: { state: attempt.status, updated_at: finished, finished_at: finished },
      },
      upsert: true,
    },
  };
}

function usageEvent(job, attempt) {
  return buildGatewayUsageEvent({
    attemptId: attempt.attempt_id,
    requestId: job.request_id,
    credentialId: attempt.credential_id,
    accountEmail: job.account_email,
    apiKeyId: job.api_key_id,
    product: job.product,
    operation: job.operation,
    status: attempt.status,
    occurredAt: new Date(job.finished_at),
    latencyMs: attempt.latency_ms,
    retries: attempt.retries,
    ...(attempt.retry_planned && { retryPlanned: true }),
    usage: toInputUsage(attempt.usage),
  });
}

// Inserts events unordered. An event that already exists is fine when identical (a replayed job).
async function insertUsageEvents(collection, events, requestIds, log) {
  if (!events.length) return false;
  try {
    const result = await collection.insertMany(events, { ordered: false, writeConcern: { w: 'majority' } });
    return result?.acknowledged === true;
  } catch (error) {
    const writeErrors = [error?.writeErrors ?? []].flat();
    if (error?.code !== 11000 || !writeErrors.length || writeErrors.some(item => item.code !== 11000)) throw error;
    const ids = writeErrors.map(item => events[item.index]._id);
    // A duplicate can be visible on the primary before it is majority committed.
    const existing = new Map((await collection.find(
      { _id: { $in: ids } },
      { readConcern: { level: 'majority' }, readPreference: 'primary' },
    ).toArray()).map(doc => [doc._id, doc]));
    let matches = true;
    for (const id of ids) {
      const found = existing.get(id);
      if (!found) throw new Error('Duplicate gateway usage event is not majority committed');
      const event = events.find(candidate => candidate._id === id);
      if (!isDeepStrictEqual(event, found)) {
        matches = false;
        log.warn?.('[gateway] persist usage event conflict', { requestId: requestIds.get(id) });
      }
    }
    return matches;
  }
}

/** Writes jobs to MongoDB, one bulk call per collection. Safe to run again for the same jobs. */
export async function persistJobs(jobs, { db, log = console,
  pressure = config.gatewayDecisionShadowEnabled ? persistPressureShadow : null,
  freshness = config.gatewayDecisionShadowEnabled ? usageFreshnessShadow : null } = {}) {
  if (!jobs.length) return;
  const database = db ?? await getDb();
  const attemptOps = [];
  const events = [];
  const requestIds = new Map();
  for (const job of jobs) {
    for (const attempt of job.attempts) {
      attemptOps.push(attemptOperation(job, attempt));
      const event = usageEvent(job, attempt);
      events.push(event);
      requestIds.set(event._id, job.request_id);
    }
  }
  const operations = jobs.map(requestOperation);
  const started = pressure ? performance.now() : 0;
  const record = completed => {
    try { pressure?.write(performance.now() - started, completed); }
    catch { /* Never change persistence, acknowledgement or retry behavior. */ }
  };
  let usageAcknowledged;
  try {
    [, , usageAcknowledged] = await Promise.all([
      database.collection('gateway_requests').bulkWrite(operations, { ordered: false }),
      attemptOps.length && database.collection('gateway_provider_attempts').bulkWrite(attemptOps, { ordered: false }),
      insertUsageEvents(database.collection('gateway_usage_events'), events, requestIds, log),
    ]);
  } catch (error) {
    record(false);
    throw error;
  }
  record(true);
  try { if (freshness && usageAcknowledged === true) for (const item of jobs) if (item.attempts?.length) freshness.observe('durable', item.request_id); }
  catch { /* No changes to the Mongo result or Redis acknowledgement. */ }
}

/** Writes one job to MongoDB. Safe to run again for the same job. */
export const persistJob = (job, options) => persistJobs([job], options);

// Stream length above this means Mongo writes are falling behind; Redis memory grows with it.
export const PERSIST_BACKLOG_ALERT = 10_000;

export function isPersistBacklogHigh(backlog) {
  return backlog.length !== null && backlog.length > PERSIST_BACKLOG_ALERT;
}

const BACKLOG_PROBE_TIMEOUT_MS = 750;
async function readBacklogCount(probe, timeoutMs) {
  let timer;
  try {
    const raw = await Promise.race([
      Promise.resolve().then(probe),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    const count = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** A stalled count must not mask a healthy sibling, and unknown is never zero. */
export async function getPersistBacklog(redis, timeoutMs = BACKLOG_PROBE_TIMEOUT_MS) {
  try {
    const connection = redis ?? getRedis();
    const [length, pending] = await Promise.all([
      readBacklogCount(() => connection.xlen(PERSIST_STREAM), timeoutMs),
      readBacklogCount(async () => (await connection.xpending(PERSIST_STREAM, GROUP))?.[0], timeoutMs),
    ]);
    return { length, pending };
  } catch {
    return { length: null, pending: null };
  }
}

export function getPersistBacklogAge(redis) {
  return readBacklogCount(() => readPersistAge(redis ?? getRedis(), PERSIST_STREAM), BACKLOG_PROBE_TIMEOUT_MS);
}

// Do not delete an entry if Redis cannot acknowledge it first. MULTI executes
// later commands even if one command returned an error.
const ACK_PERSISTED_LUA = `
  local acknowledged = redis.call('XACK', KEYS[1], ARGV[1], unpack(ARGV, 2))
  local removed = redis.call('XDEL', KEYS[1], unpack(ARGV, 2))
  return {acknowledged, removed}
`;

async function acknowledgePersisted(redis, ids) {
  const receipt = await runScript(redis, ACK_PERSISTED_LUA, 1, PERSIST_STREAM, GROUP, ...ids);
  if (!Array.isArray(receipt) || receipt.length !== 2 ||
      !receipt.every(count => Number.isSafeInteger(count) && count >= 0 && count <= ids.length)) {
    throw new Error('Persisted stream cleanup was not acknowledged');
  }
}

function parseJob(fields) {
  try { return JSON.parse(fields[fields.indexOf('job') + 1]); } catch { return null; }
}

// One entry at a time: leave a failure pending so it is retried after the idle time, then moved to the dead stream.
async function handle(redis, id, fields, { persistOne, log, deadShadow }) {
  const job = parseJob(fields);
  try {
    if (!job) throw new Error('Unreadable persist job');
    await persistOne(job);
  } catch (error) {
    const [entry] = await redis.xpending(PERSIST_STREAM, GROUP, id, id, 1).catch(() => []);
    const deliveries = Number(entry?.[3] ?? 1);
    if (!job || deliveries >= MAX_DELIVERIES) {
      const reason = !job ? 'UNREADABLE_JOB' : 'PERSIST_RETRY_LIMIT';
      let moved = false;
      try {
        const copy = await runScript(redis, DEAD_LETTER_LUA, 2, PERSIST_STREAM, PERSIST_DEAD_STREAM,
          GROUP, id, reason, fields[fields.indexOf('job') + 1] ?? '');
        if (copy === 0) return; // no longer pending
        if (typeof copy !== 'string' || !/^\d+-\d+$/.test(copy)) throw new Error('Dead-letter write unconfirmed');
        moved = true;
        try { deadShadow?.observe(confirmedDeadLetterCategory(job, error)); } catch { /* Shadow evidence only. */ }
        log.error?.('[gateway] persist job moved to the dead stream', { id, reason });
      } catch {
        try { if (!moved) deadShadow?.observe('unconfirmed'); } catch { /* Shadow evidence only. */ }
        log.warn?.('[gateway] persist dead-letter move unconfirmed', { id, reason });
      }
    } else {
      log.warn?.('[gateway] persist job failed, will retry', { id, deliveries });
    }
    return;
  }
  await acknowledgePersisted(redis, [id]);
}

/**
 * Persists stream entries together and acks them in one transaction. If the batch write fails, each entry
 * goes through the one-at-a-time path so a single bad job cannot block the rest.
 */
export async function processEntries(redis, entries, { persistMany = persistJobs, persistOne = persistJob, log = console,
  deadShadow = config.gatewayDecisionShadowEnabled ? deadLetterShadow : null } = {}) {
  const single = { persistOne, log, deadShadow };
  const valid = [];
  for (const [id, fields] of entries) {
    const job = parseJob(fields);
    if (job) valid.push({ id, fields, job });
    else await handle(redis, id, fields, single);
  }
  if (!valid.length) return;
  try {
    await persistMany(valid.map(item => item.job), { log });
  } catch (error) {
    log.warn?.('[gateway] persist batch failed, retrying one job at a time', { size: valid.length, message: error?.message });
    for (const { id, fields } of valid) await handle(redis, id, fields, single);
    return;
  }
  const ids = valid.map(item => item.id);
  await acknowledgePersisted(redis, ids);
}

/**
 * Starts the worker loop on its own Redis connection (a blocking read must not share the request connection).
 * Returns a function that stops it and waits for the current batch.
 */
export function startFastPersistWorker({ log = console, persistMany = persistJobs, persistOne = persistJob } = {}) {
  const consumer = `${hostname()}-${process.pid}`;
  let stopped = false;
  let connection = null;
  let lastReclaim = 0;

  // This loop owns retries and failover. The shared client's reconnect policy
  // treats the expected BUSYGROUP on restart as a disconnect, leaving the next
  // read queued indefinitely if shutdown interrupts that reconnect.
  const open = () => (connection = getRedis().duplicate({
    enableAutoPipelining: false, reconnectOnError: null, retryStrategy: null,
  }));

  async function ensureGroup(redis) {
    try { await redis.xgroup('CREATE', PERSIST_STREAM, GROUP, '0', 'MKSTREAM'); }
    catch (error) { if (!String(error?.message).includes('BUSYGROUP')) throw error; }
  }

  async function readBatch(redis, from) {
    const reply = await redis.xreadgroup('GROUP', GROUP, consumer, 'COUNT', BATCH,
      ...(from === '>' ? ['BLOCK', BLOCK_MS] : []), 'STREAMS', PERSIST_STREAM, from);
    const entries = reply?.[0]?.[1] ?? [];
    await processEntries(redis, entries, { persistMany, persistOne, log });
    return entries.length;
  }

  async function reclaim(redis) {
    lastReclaim = Date.now();
    const reply = await redis.xautoclaim(PERSIST_STREAM, GROUP, consumer, RECLAIM_IDLE_MS, '0-0', 'COUNT', BATCH);
    // Entries deleted from the stream come back with null fields; skip them.
    await processEntries(redis, (reply?.[1] ?? []).filter(([, fields]) => fields), { persistMany, persistOne, log });
  }

  // A failover can switch the shared client while the old instance stays healthy, so this
  // connection would never error and the worker would keep reading the old stream. Closing it
  // makes the loop reopen on the current getRedis().
  const onFailover = () => connection?.disconnect();
  redisEvents.on('failover', onFailover);

  const loop = (async () => {
    while (!stopped) {
      try {
        const redis = connection ?? open();
        await ensureGroup(redis);
        // Entries this consumer read before a restart come first, then new ones.
        if (!stopped) await readBatch(redis, '0');
        while (!stopped) {
          if (Date.now() - lastReclaim > RECLAIM_EVERY_MS) await reclaim(redis);
          if (!stopped) await readBatch(redis, '>');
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
    redisEvents.off('failover', onFailover);
    connection?.disconnect();
    await loop.catch(() => {});
  };
}
