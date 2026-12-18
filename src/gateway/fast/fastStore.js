// Redis side of the queue based fast path. One call admits the request (idempotency,
// quota and concurrency), one pipeline finishes it (state, lease release, persist job).
// No database is touched here. The persist worker writes the job to MongoDB later.
import { createHash, randomUUID } from 'node:crypto';
import { config } from '../../config.js';
import { usageFreshnessShadow } from '../usageFreshnessShadow.js';
import { concurrencyWaitMs, waitForConcurrency } from '../concurrencyWait.js';
import { canonicalPayloadHash, claimAdmissionReservationAndDispatch, createOrGetAdmission, discardUnclaimedAdmission } from '../../db/admissions.js';
import { getRedis } from '../../redis/client.js';
import { runScript } from '../../redis/scripts.js';
import { sharedAccountHour } from '../sharedAccountQuota.js';
import {
  FINALIZE_GATEWAY_RESERVATION_LUA,
  RESERVE_GATEWAY_QUOTA_LUA,
  ensureGatewayQuotaReady,
  isGatewayQuotaRecoveryEnabled,
  journalFastSharedReservation,
  keysFor,
  releaseFastSharedReservation,
  sharedQuotaScriptArgs,
} from '../../redis/gatewayReservation.js';

export const PERSIST_STREAM = 'gateway:persist:v1';
export const PERSIST_DEAD_STREAM = 'gateway:persist:dead:v1';
export const REQUEST_TTL_SECONDS = 24 * 60 * 60;
// A request still DISPATCHING after the longest provider time plus this margin is reported as UNRESOLVED.
const STALE_MARGIN_MS = 60_000;

const requestKey = requestId => `gateway:fast:req:${requestId}`;

// Idempotency first. A replay returns the stored record. A new request then runs the same quota
// script as the database backed flow and records itself in the same atomic call.
const RECORD_NEW_REQUEST = `
  redis.call('SET', KEYS[4], ARGV[10], 'EX', ARGV[13])
  redis.call('HSET', KEYS[5], 'request_id', ARGV[10], 'payload_hash', ARGV[11], 'state', 'DISPATCHING',
    'created_ms', ARGV[12], 'meta', ARGV[14])
  redis.call('EXPIRE', KEYS[5], ARGV[13])
  return {1, 'reserved'}
`;
const RESERVED_RETURN = "return {1, 'reserved'}";
if (!RESERVE_GATEWAY_QUOTA_LUA.includes(RESERVED_RETURN)) throw new Error('Reserve script changed');
export const ADMIT_LUA = `
  local existing = redis.call('GET', KEYS[4])
  if existing then
    local record = redis.call('HMGET', 'gateway:fast:req:' .. existing, 'payload_hash', 'state', 'created_ms')
    return {2, existing, record[1] or '', record[2] or '', record[3] or ''}
  end
  -- A Redis that lost its state (failover) must be rebuilt from the journal before it counts quota.
  -- After the replay check so a retried request still sees its stored record.
  if ARGV[15] == '1' and redis.call('EXISTS', KEYS[6]) == 0 then return {0, 'recovering'} end
  ${RESERVE_GATEWAY_QUOTA_LUA.replace(RESERVED_RETURN, RECORD_NEW_REQUEST)}
`;

function idempotencyKeyFor({ accountEmail, installationId, product, operation, idempotencyKey }) {
  const scope = [accountEmail.toLowerCase(), installationId, product, operation, idempotencyKey].join('\u0000');
  return `gateway:fast:idem:${createHash('sha256').update(scope).digest('hex')}`;
}

function effectiveState(state, createdMs, maxProviderMs) {
  if (state !== 'DISPATCHING') return state;
  const age = Date.now() - Number(createdMs);
  return Number.isFinite(age) && age > maxProviderMs + STALE_MARGIN_MS ? 'UNRESOLVED' : state;
}

/**
 * Admits one request, waiting briefly for a concurrency slot when needed.
 * Returns created (with the quota lease), denied, replayed or conflict.
 */
export async function fastAdmit({ request, reservation, maxProviderMs, signal }) {
  await ensureGatewayQuotaReady();
  // Join the durable app identity before touching the counter. After a Redis
  // outage a retry still finds its existing admission and cannot run again.
  const durable = reservation.sharedAccountQuota && isGatewayQuotaRecoveryEnabled();
  const claim = durable ? await createOrGetAdmission(request) : null;
  if (claim?.status === 'conflict') return { status: 'conflict', requestId: claim.admission.request_id };
  if (claim?.status === 'replayed') return {
    status: 'replayed', requestId: claim.admission.request_id,
    state: effectiveState(claim.admission.state, claim.admission.created_at.getTime(), maxProviderMs),
  };
  const requestId = claim?.admission.request_id ?? randomUUID();
  const leaseToken = randomUUID();
  const createdMs = Date.now();
  const scope = { ...reservation, accountEmail: request.accountEmail, installationId: request.installationId,
    product: request.product, reservationId: requestId,
    ...(reservation.sharedAccountQuota && { sharedQuotaBucket: sharedAccountHour(createdMs) }) };
  const keys = keysFor(scope);
  const payloadHash = canonicalPayloadHash(request.payload);
  const meta = JSON.stringify({
    account_email: request.accountEmail.toLowerCase(), installation_id: request.installationId,
    product: request.product, operation: request.operation, idempotency_key: request.idempotencyKey,
  });
  const { limits, units, quotaTtlSeconds, leaseTtlSeconds } = reservation;
  const recoveryFlag = isGatewayQuotaRecoveryEnabled() ? '1' : '0';
  const admit = () => {
    const shared = sharedQuotaScriptArgs(scope);
    return runScript(
      getRedis(), ADMIT_LUA, 6 + shared.keys.length, keys.quota, keys.concurrent, keys.reservation, idempotencyKeyFor(request), requestKey(requestId),
      keys.ready, ...shared.keys,
      units.requests, units.tokens, units.concurrent, limits.requests, limits.tokens, limits.concurrent,
      quotaTtlSeconds, leaseTtlSeconds, leaseToken, requestId, payloadHash, createdMs, REQUEST_TTL_SECONDS, meta,
      recoveryFlag, ...shared.args,
    );
  };
  let reply;
  let recoveryRetries = 0;
  const concurrencyWaitUntil = Date.now() + concurrencyWaitMs(maxProviderMs);
  while (true) {
    if (signal?.aborted) {
      reply = [0, 'cancelled'];
      break;
    }
    const journal = await journalFastSharedReservation(scope, leaseToken);
    reply = await admit();
    if (reply[0] === 1) break;
    if (journal) await journal.discard();
    // Neither refusal changes counters. Keep the same logical admission for retry.
    if (reply[1] === 'hour_changed') scope.sharedQuotaBucket = reply[2];
    else if (reply[1] === 'recovering' && recoveryRetries++ < 2) await ensureGatewayQuotaReady({ force: true });
    else if (reply[1] === 'concurrent' && Date.now() < concurrencyWaitUntil) {
      if (!await waitForConcurrency(signal)) {
        reply = [0, signal?.aborted ? 'cancelled' : 'concurrent'];
        break;
      }
    }
    else break;
  }
  if (claim && reply[0] !== 1) await discardUnclaimedAdmission(requestId);
  if (reply[1] === 'cancelled') return { status: 'cancelled' };
  if (reply[0] === 2) {
    const [, existingId, existingHash, state, createdMs] = reply;
    if (existingHash !== payloadHash) return { status: 'conflict', requestId: existingId };
    return { status: 'replayed', requestId: existingId, state: effectiveState(state, createdMs, maxProviderMs) };
  }
  if (reply[0] !== 1) return { status: 'denied', reason: reply[1] };
  if (claim) {
    const dispatch = await claimAdmissionReservationAndDispatch({ requestId, leaseToken });
    if (dispatch.status !== 'transitioned') throw new Error('Shared gateway dispatch claim was lost');
  }
  return { status: 'created', requestId, lease: { ...scope, leaseToken }, createdMs, payloadHash };
}

/**
 * Finishes a request in one pipeline: releases the quota lease (unless the outcome is unknown),
 * stores the final state for replays and status reads, and queues the persist job.
 */
export function fastFinish({ lease, requestId, state, usage, job, releaseLease },
  { freshness = config.gatewayDecisionShadowEnabled ? usageFreshnessShadow : null } = {}) {
  const keys = keysFor(lease);
  const pipeline = getRedis().multi();
  if (releaseLease) pipeline.eval(FINALIZE_GATEWAY_RESERVATION_LUA, 2, keys.concurrent, keys.reservation, lease.leaseToken);
  pipeline.hset(requestKey(requestId), 'state', state, 'usage', JSON.stringify(usage ?? null), 'finished_ms', Date.now());
  // No MAXLEN: a cap would drop jobs MongoDB has not written yet. The worker XDELs acked entries,
  // so the stream length is the unpersisted backlog (watched by the persist backlog alert).
  pipeline.xadd(PERSIST_STREAM, '*', 'job', JSON.stringify(job));
  return pipeline.exec().then(async results => {
    if (!Array.isArray(results) || results.length !== (releaseLease ? 3 : 2) ||
        results.some(result => !Array.isArray(result) || result.length !== 2)) {
      throw new Error('Redis did not acknowledge the gateway finish');
    }
    const failed = results.find(([error]) => error);
    if (failed) throw failed[0];
    const [, streamId] = results.at(-1);
    if (typeof streamId !== 'string' || !/^\d+-\d+$/.test(streamId)) {
      throw new Error('Redis did not acknowledge the gateway persist job');
    }
    try {
      const receipt = results?.at(-1)?.[1];
      if (freshness && Array.isArray(job?.attempts) && job.attempts.length && typeof receipt === 'string' && /^\d+-\d+$/.test(receipt)) {
        freshness.observe('queued', requestId);
      }
    } catch { /* No changes to the Redis acknowledgement or quota release. */ }
    if (releaseLease) {
      // The Redis finish already committed. A failed journal release can expire
      // naturally, and must not replay the persist job.
      await releaseFastSharedReservation(lease).catch(() => {});
    }
  });
}

/** Safe status of one request for its owner, or null when Redis does not have it. */
export async function fastReadStatus({ requestId, accountEmail, installationId, product, maxProviderMs }) {
  const record = await getRedis().hgetall(requestKey(requestId));
  if (!record?.request_id) return null;
  let meta;
  try { meta = JSON.parse(record.meta); } catch { return null; }
  if (meta.account_email !== accountEmail.toLowerCase() || meta.installation_id !== installationId || meta.product !== product) {
    return null;
  }
  let usage = null;
  try { usage = record.usage ? JSON.parse(record.usage) : null; } catch { usage = null; }
  const created = Number(record.created_ms);
  const finished = Number(record.finished_ms);
  return {
    request_id: record.request_id,
    state: effectiveState(record.state, record.created_ms, maxProviderMs),
    operation: meta.operation,
    created_at: new Date(created),
    updated_at: new Date(Number.isFinite(finished) ? finished : created),
    usage,
  };
}
