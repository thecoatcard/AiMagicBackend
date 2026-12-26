// Redis side of the queue based fast path. One call admits the request (idempotency,
// quota and concurrency), one pipeline finishes it (state, lease release, persist job).
// No database is touched here. The persist worker writes the job to MongoDB later.
import { createHash, randomUUID } from 'node:crypto';
import { ensureGatewayExecutionIndexes } from '../executionIndexes.js';
import { config } from '../../config.js';
import { usageFreshnessShadow } from '../usageFreshnessShadow.js';
import { projectRequestState } from '../requestStatusPolicy.js';
import { concurrencyWaitMs, waitForConcurrency } from '../concurrencyWait.js';
import { adoptGatewayFastReceipt, canonicalPayloadHash, claimAdmissionReservationAndDispatch, createOrGetAdmission, discardUnclaimedAdmission, findGatewayAdmissionReplay } from '../../db/admissions.js';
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
  sharedQuotaScriptArgs, validateGatewayReservation,
} from '../../redis/gatewayReservation.js';

export const PERSIST_STREAM = 'gateway:persist:v1';
export const PERSIST_DEAD_STREAM = 'gateway:persist:dead:v1';
export const REQUEST_TTL_SECONDS = 24 * 60 * 60;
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

const OPEN_STATES = new Set(['ADMITTED', 'RESERVED', 'DISPATCHING']);

function toReplay(admission, payload, maxProviderMs) {
  const requestId = admission.request_id;
  return admission.payload_hash !== canonicalPayloadHash(payload)
    ? { status: 'conflict', requestId }
    : { status: 'replayed', requestId, state: projectRequestState(admission.state, admission.created_at, maxProviderMs) };
}

/** Check for an old fast receipt before allowing the normal path to dispatch. */
export async function findLegacyFastAdmissionReplay(request, { maxProviderMs } = {}) {
  const redis = getRedis();
  const requestId = await redis.get(idempotencyKeyFor(request));
  if (!requestId) return null;
  const [id, payloadHash, state, createdMs, metadata] = await redis.hmget(
    requestKey(requestId), 'request_id', 'payload_hash', 'state', 'created_ms', 'meta',
  );
  let scope;
  try { scope = JSON.parse(metadata); } catch { throw new Error('Fast admission receipt metadata unavailable'); }
  if (id !== requestId || !state || !payloadHash || !scope ||
      scope.account_email !== request.accountEmail.toLowerCase() || scope.installation_id !== request.installationId ||
      scope.product !== request.product || scope.operation !== request.operation || scope.idempotency_key !== request.idempotencyKey) {
    throw new Error('Fast admission receipt could not be verified');
  }
  if(request.recoveryAccountId!==undefined||request.usageAccountId!==undefined)return {status:'conflict',requestId:null};
  // A legacy pointer is evidence of acceptance, not a new dispatch claim.
  await ensureGatewayExecutionIndexes();
  const imported = await adoptGatewayFastReceipt(request, { requestId, payloadHash, state, createdMs: Number(createdMs) });
  return toReplay({ ...imported, state: OPEN_STATES.has(imported.state) && !OPEN_STATES.has(state) ? state : imported.state },
    request.payload, maxProviderMs);
}

/** Recover an existing receipt from the durable scope or from a verified pre-upgrade pointer. */
export async function findFastAdmissionReplay(request, { maxProviderMs } = {}) {
  const existing = await findGatewayAdmissionReplay(request);
  if (!existing) return findLegacyFastAdmissionReplay(request, { maxProviderMs });
  if (existing.status !== 'replayed') return existing;
  const fast = OPEN_STATES.has(existing.state) ? await fastReadStatus({ ...request, requestId: existing.requestId }).catch(() => null) : null;
  return {
    status: 'replayed', requestId: existing.requestId,
    state: projectRequestState(fast && !OPEN_STATES.has(fast.state) ? fast.state : existing.state, existing.createdAt, maxProviderMs),
  };
}

/**
 * Admits one request, waiting briefly for a concurrency slot when needed.
 * Returns created (with the quota lease), denied, replayed or conflict.
 */
export async function fastAdmit({ request, reservation, maxProviderMs, signal }) {
  validateGatewayReservation(reservation, { configuredApiLimits: request.product === 'api' });
  await ensureGatewayExecutionIndexes();
  const replay = await findFastAdmissionReplay(request, { maxProviderMs });
  if (replay) return replay;
  await ensureGatewayQuotaReady();
  // Both executor modes now use the same unique, scoped admission fence.
  const claim = await createOrGetAdmission(request);
  if (claim?.status === 'conflict') return { status: 'conflict', requestId: claim.admission.request_id };
  if (claim?.status === 'replayed') return {
    status: 'replayed', requestId: claim.admission.request_id,
    state: projectRequestState(claim.admission.state, claim.admission.created_at, maxProviderMs),
  };
  const requestId = claim.admission.request_id;
  const leaseToken = randomUUID();
  const createdMs = Date.now();
  const scope = { ...reservation, accountEmail: request.accountEmail, installationId: request.installationId,
    product: request.product, reservationId: requestId,
    ...(reservation.sharedAccountQuota && { sharedQuotaBucket: sharedAccountHour(createdMs) }) };
  const keys = keysFor(scope);
  const payloadHash = canonicalPayloadHash(request.payload);
  const meta = JSON.stringify({
    account_email: request.accountEmail.toLowerCase(), installation_id: request.installationId,
    ...(claim.admission.usage_scope_version===1&&{usage_account_id:claim.admission.usage_account_id,usage_scope_version:1}),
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
  const concurrencyWaitUntil = Date.now() + concurrencyWaitMs(maxProviderMs, request);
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
      if (!await waitForConcurrency(signal, concurrencyWaitUntil - Date.now())) {
        reply = [0, signal?.aborted ? 'cancelled' : 'concurrent'];
        break;
      }
    }
    else break;
  }
  if (claim && reply[0] !== 1) await discardUnclaimedAdmission(requestId);
  if (reply[1] === 'cancelled') return { status: 'cancelled' };
  if (reply[0] === 2) {
    // A rollout-era writer won the Redis race. Record and return only its
    // verified receipt; never dispatch with the now-discarded Mongo claim.
    const existing = await findLegacyFastAdmissionReplay(request, { maxProviderMs });
    if (!existing) throw new Error('Existing fast admission is not confirmed');
    return existing;
  }
  if (reply[0] !== 1) return { status: 'denied', reason: reply[1] };
  if (claim) {
    const dispatch = await claimAdmissionReservationAndDispatch({ requestId, leaseToken });
    if (dispatch.status !== 'transitioned') throw new Error('Shared gateway dispatch claim was lost');
  }
  return { status: 'created', requestId, lease: { ...scope, leaseToken }, createdMs, payloadHash };
}

const FINISH_STATUS_LUA = `
-- An evicted or expired hash has no owner/installation metadata. Do not
-- recreate a partial status; persist the canonical job independently.
if redis.call('HGET', KEYS[1], 'request_id') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'state', ARGV[2], 'usage', ARGV[3], 'finished_ms', ARGV[4])
if redis.call('TTL', KEYS[1]) == -1 then redis.call('EXPIRE', KEYS[1], ARGV[5]) end
return 1
`;

/**
 * Finishes a request in one pipeline: releases the quota lease (unless the outcome is unknown),
 * stores the final state for replays and status reads, and queues the persist job.
 */
export function fastFinish({ lease, requestId, state, usage, job, releaseLease },
  { freshness = config.gatewayDecisionShadowEnabled ? usageFreshnessShadow : null } = {}) {
  const keys = keysFor(lease);
  const pipeline = getRedis().multi();
  if (releaseLease) pipeline.eval(FINALIZE_GATEWAY_RESERVATION_LUA, 2, keys.concurrent, keys.reservation, lease.leaseToken);
  pipeline.eval(FINISH_STATUS_LUA, 1, requestKey(requestId), requestId,
    state, JSON.stringify(usage ?? null), Date.now(), REQUEST_TTL_SECONDS);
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
    const receipt = results.at(-1)?.[1];
    if (typeof receipt !== 'string' || !/^\d+-\d+$/.test(receipt)) {
      throw new Error('Redis did not acknowledge the gateway persist job');
    }
    try {
      if (freshness && Array.isArray(job?.attempts) && job.attempts.length) {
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
export async function fastReadStatus({ requestId, accountEmail, installationId, product }) {
  const record = await getRedis().hgetall(requestKey(requestId));
  if (!record || record.request_id !== requestId) return null;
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
    state: record.state,
    operation: meta.operation,
    created_at: new Date(created),
    updated_at: new Date(Number.isFinite(finished) ? finished : created),
    usage,
  };
}
