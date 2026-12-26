import { randomUUID } from 'node:crypto';
import { ADMISSION_STATES as STATE } from '../../db/admissions.js';
import { gatewayUsageScope, normalizeGatewayUsage } from '../../db/gatewayUsageEvents.js';
import { dispatchWithSignal } from '../executeGatewayRequest.js';
import { planGatewayRetry } from '../retryPlanning.js';
import { fastAdmit, fastFinish } from './fastStore.js';
import { keyRing } from './keyRing.js';
import { sharedProviderPool } from '../sharedProviderPool.js';

const MAX_ATTEMPTS = 9;
const MAX_UNPUBLISHED_FINISHES = 1_000;
const RETRY_EVERY_MS = 5_000;
const SHUTDOWN_DRAIN_MS = 5_000;
const SHUTDOWN_RETRY_MS = 250;

// Finish work runs after the response is ready. The set lets shutdown wait for it.
const pending = new Set();
// Each potentially created admission reserves a slot until its Redis job is published.
// That bounds the sum of active requests, first writes, and queued/in-flight retries.
let reservedFinishes = 0;
const retryBuffer = [];
let retryTimer = null;
let activeRetry = null;
let shutdownDrain = null;
let stopRetrying = false;

function runInBackground(task) {
  const tracked = task.finally(() => pending.delete(tracked)).catch(() => {});
  pending.add(tracked);
}

async function publishFinish(entry) {
  try {
    await entry.write(entry.args);
    reservedFinishes--;
  } catch {
    // The admission already reserved this slot; a failed publication never discards the job.
    retryBuffer.push(entry);
    scheduleRetry();
  }
}

function retryFinishes() {
  if (activeRetry) return activeRetry;
  if (stopRetrying || !retryBuffer.length) return;
  const batch = retryBuffer.splice(0);
  activeRetry = (async () => {
    for (let i = 0; i < batch.length; i++) {
      if (stopRetrying) {
        // The process is closing. Keep unattempted jobs in the outstanding accounting.
        retryBuffer.unshift(...batch.slice(i));
        break;
      }
      await publishFinish(batch[i]);
    }
  })().finally(() => {
    activeRetry = null;
    scheduleRetry();
  });
  return activeRetry;
}

function scheduleRetry() {
  if (shutdownDrain || retryTimer || activeRetry || retryBuffer.length === 0) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void retryFinishes();
  }, RETRY_EVERY_MS);
  retryTimer.unref?.();
}

function finishInBackground(deps, args) {
  const entry = { write: value => deps.finish(value), args };
  if (stopRetrying) {
    retryBuffer.push(entry);
    return;
  }
  runInBackground(Promise.resolve().then(() => publishFinish(entry)));
}

/** Waits for current finish writes and makes a pass over queued retries. */
export async function flushFastFinishes() {
  await Promise.allSettled([...pending]);
  clearRetryTimer();
  await retryFinishes();
}

function clearRetryTimer() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

/** Stop admissions and drain acknowledged finishes until the shutdown budget is exhausted. */
export function drainFastFinishes({ timeoutMs = SHUTDOWN_DRAIN_MS, retryDelayMs = SHUTDOWN_RETRY_MS } = {}) {
  if (shutdownDrain) return shutdownDrain;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000 ||
      !Number.isSafeInteger(retryDelayMs) || retryDelayMs < 1 || retryDelayMs > 30_000) {
    throw new TypeError('Fast finish drain times must be bounded positive integers');
  }
  clearRetryTimer();
  // Assign the shared promise before starting the drain, so callbacks cannot re-arm the normal timer.
  shutdownDrain = Promise.resolve().then(async () => {
    let timer;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        stopRetrying = true;
        resolve();
      }, timeoutMs);
    });
    try {
      while (!stopRetrying && (reservedFinishes > 0 || pending.size || activeRetry)) {
        const attempt = retryFinishes();
        await Promise.race([Promise.allSettled([...pending, attempt]), deadline]);
        if (stopRetrying || (reservedFinishes === 0 && pending.size === 0 && !activeRetry)) break;
        let nextPass;
        try {
          await Promise.race([new Promise(resolve => { nextPass = setTimeout(resolve, retryDelayMs); }), deadline]);
        } finally {
          clearTimeout(nextPass);
        }
      }
      return {
        drained: reservedFinishes === 0 && pending.size === 0 && !activeRetry,
        outstanding: reservedFinishes,
        backgroundTasks: pending.size,
      };
    } finally {
      clearTimeout(timer);
    }
  });
  return shutdownDrain;
}

function safeUsage(usage) {
  try { return normalizeGatewayUsage(usage); } catch { return null; }
}

/**
 * Queue based executor. When shared quota is enabled, admission can use a durable journal.
 * Shared-pool enforcement also leases the provider credential in MongoDB. The result goes
 * to the persist queue after the response is ready. Only a known failure before usable
 * output moves to another key or model.
 */
export async function executeFastRequest({
  request, reservation, credentialId, maxProviderMs, signal, dispatch, retry, credentialExcludeIds = [],
  releaseConcurrencyOnDisconnect = request.product === 'api' && request.operation === 'api_chat',
}, deps = { admit: fastAdmit, finish: fastFinish, ring: keyRing }) {
  const { credential_id: firstCredential } = gatewayUsageScope({ ...request, credentialId });
  if (!Number.isInteger(maxProviderMs) || maxProviderMs < 1 || maxProviderMs > 2_147_483_647) {
    throw new TypeError('maxProviderMs must be a valid timeout');
  }
  if (typeof dispatch !== 'function') throw new TypeError('A provider adapter is required');
  if (retry !== undefined && typeof retry !== 'function') throw new TypeError('retry must be a function');
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
  if (signal?.aborted) return { status: 'cancelled' };

  const api = request.product === 'api';
  const pool = reservation.sharedAccountQuota?.mode === 'enforce' ? deps.sharedPool ?? sharedProviderPool : null;
  const begun = performance.now();
  const timing = { attempts: 0 };
  let admitted;
  let providerMayHaveRun = false;
  let finalState = null;
  const attempts = [];
  let heldLease = null;
  if (shutdownDrain || reservedFinishes >= MAX_UNPUBLISHED_FINISHES) return { status: 'unavailable' };
  reservedFinishes++;
  let finishHandedOff = false;
  try {
    admitted = await deps.admit({ request, reservation, maxProviderMs, signal });
    timing.admit = Math.round(performance.now() - begun);
    if (admitted.status === 'cancelled') return { status: 'cancelled' };
    if (admitted.status === 'conflict') return { status: 'conflict', requestId: admitted.requestId };
    if (admitted.status === 'replayed') return { status: 'replayed', requestId: admitted.requestId, state: admitted.state };
    if (admitted.status === 'denied') return { status: 'denied', reason: admitted.reason };
    const { requestId, lease, createdMs } = admitted;
    const leaseMs = reservation.leaseTtlSeconds * 1000;

    let candidate = { credentialId: firstCredential, dispatch, credentialExcludeIds };
    let result = null;
    for (let attemptNumber = 1; attemptNumber <= MAX_ATTEMPTS && !result; attemptNumber++) {
      timing.attempts = attemptNumber;
      let id = gatewayUsageScope({ ...request, credentialId: candidate.credentialId }).credential_id;
      const leaseStarted = performance.now();
      const excludeIds = candidate.credentialExcludeIds ?? [];
      const durable = pool && await pool.acquire({ credentialId: id, product: request.product, ttlMs: maxProviderMs,
        ...(excludeIds.length && { excludeIds }) });
      if (durable) id = durable.credentialId;
      let token = pool ? durable?.leaseToken : excludeIds.includes(id) ? null : deps.ring.lease(id, maxProviderMs);
      if (!pool && !token) {
        // A lease race must respect the same model-specific exclusions as the selection.
        const selection = { product: request.product, excludeIds: [...new Set([id, ...excludeIds])] };
        const other = api ? deps.ring.selectCached(selection) : await deps.ring.select(selection);
        if (other && !selection.excludeIds.includes(other)) { id = other; token = deps.ring.lease(id, maxProviderMs); }
      }
      if (!token) {
        finalState = attemptNumber === 1 ? STATE.CANCELLED : STATE.FAILED;
        result = { status: attemptNumber === 1 ? 'unavailable' : 'failed', requestId };
        break;
      }
      heldLease = { id, token, durable };
      const attempt = { attempt_id: randomUUID(), attempt_number: attemptNumber, credential_id: id,
        started_at: new Date().toISOString() };
      const key = durable ? await pool.read(durable).catch(() => null)
        : api ? deps.ring.cachedMaterial(id) : await deps.ring.material(id).catch(() => null);
      const providerRemaining = maxProviderMs - (durable ? Math.ceil(performance.now() - leaseStarted) : 0);
      const remaining = Math.min(providerRemaining, leaseMs - (Date.now() - createdMs)) - 100;

      let outcome = { status: STATE.CANCELLED };
      let latencyMs = null;
      const attemptDeadlineAtMs = performance.now() + Math.max(remaining, 0);
      if (key !== null && remaining > 0 && !signal?.aborted) {
        const timeout = AbortSignal.timeout(remaining);
        const dispatchSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
        const started = performance.now();
        outcome = await dispatchWithSignal(candidate.dispatch, {
          requestId, attemptId: attempt.attempt_id, credentialId: id, credentialKey: key,
          signal: dispatchSignal, deadlineAtMs: started + remaining,
        }, () => { providerMayHaveRun = true; });
        latencyMs = Math.ceil(performance.now() - started);
        timing.provider = (timing.provider ?? 0) + latencyMs;
      } else if (key === null) {
        // The credential cannot be read. Nothing was sent, so another key is safe to try.
        outcome = { status: STATE.FAILED, retryable: true };
      }

      const finishedAt = new Date().toISOString();
      let next = null;
      if (outcome.status === STATE.FAILED && outcome.retryable === true && retry && attemptNumber < MAX_ATTEMPTS && !signal?.aborted) {
        const retryStart = performance.now();
        next = await planGatewayRetry(retry, {
          attemptNumber, providerStatus: outcome.providerStatus, providerErrorClass: outcome.providerErrorClass,
          providerRateScope: outcome.providerRateScope, credentialId: id,
          ...(!durable && { canReacquireLocalCredential: () =>
            deps.ring.canReacquireForModel?.({ product: request.product, id, token }) === true }),
          ...(outcome.retryReason && { retryReason: outcome.retryReason }),
        }, { deadlineAtMs: attemptDeadlineAtMs, signal });
        timing.retrySelection = (timing.retrySelection ?? 0) + Math.round(performance.now() - retryStart);
      }
      attempts.push({ ...attempt, finished_at: finishedAt, status: outcome.status, latency_ms: latencyMs, retries: attemptNumber - 1,
        ...(next && { retry_planned: true }), usage: safeUsage(outcome.usage) });
      if (!durable) deps.ring.release(id, token);
      else if (outcome.status !== STATE.UNRESOLVED) runInBackground(pool.release(durable));
      heldLease = null;
      if (next) { candidate = next; continue; }

      finalState = outcome.status;
      result = outcome.status === STATE.SUCCEEDED
        ? { status: 'succeeded', requestId, value: outcome.value,
            ...(safeUsage(outcome.usage) && { usage: safeUsage(outcome.usage) }),
            ...(outcome.finishReason === 'MAX_TOKENS' && { finishReason: 'MAX_TOKENS' }) }
        : { status: outcome.preparationDeadline ? 'unavailable' : outcome.status.toLowerCase(), requestId, ...(outcome.status === STATE.FAILED && outcome.partialProviderFailure === true && { partialProviderFailure: true }) };
    }
    return result ?? { status: 'failed', requestId };
  } catch {
    if (!admitted?.requestId) return { status: 'unavailable' };
    finalState ??= providerMayHaveRun ? STATE.UNRESOLVED : STATE.CANCELLED;
    return { status: providerMayHaveRun ? 'unresolved' : 'unavailable', requestId: admitted.requestId };
  } finally {
    try {
      if (heldLease && !heldLease.durable) deps.ring.release(heldLease.id, heldLease.token);
      if (heldLease?.durable && !providerMayHaveRun) runInBackground(pool.release(heldLease.durable));
      if (admitted?.status === 'created') {
        const state = finalState ?? STATE.CANCELLED;
        // The client explicitly closed a stream. Its ambiguous outcome and
        // quota charge stay recorded while its concurrency slot is reused.
        const disconnectedStream = releaseConcurrencyOnDisconnect && signal?.aborted;
        const releaseAmbiguousLease = state === STATE.UNRESOLVED && disconnectedStream;
        const last = attempts.at(-1);
        const usage = [...attempts].reverse().find(item => item.status === STATE.SUCCEEDED)?.usage ?? last?.usage ?? null;
        console.info('[gateway] fast timing', { requestId: admitted.requestId, totalMs: Math.round(performance.now() - begun),
          providerAttemptsMs: attempts.map(attempt => attempt.latency_ms), ...timing });
        // Everything below runs after the result is returned, so the response never waits for it.
        finishInBackground(deps, {
          lease: admitted.lease,
          requestId: admitted.requestId,
          state,
          usage,
          releaseLease: state !== STATE.UNRESOLVED || releaseAmbiguousLease,
          job: {
            request_id: admitted.requestId,
            account_email: request.accountEmail.toLowerCase(),
            ...(request.usageAccountId&&{usage_account_id:request.usageAccountId,usage_scope_version:1}),
            ...(request.apiKeyId && { api_key_id: request.apiKeyId }),
            installation_id: request.installationId,
            product: request.product,
            operation: request.operation,
            idempotency_key: request.idempotencyKey,
            payload_hash: admitted.payloadHash,
            state,
            created_at: new Date(admitted.createdMs).toISOString(),
            finished_at: new Date().toISOString(),
            attempts,
            usage,
            ...(releaseAmbiguousLease && { quota_released: true }),
            // Lets quota recovery rebuild this reservation if Redis is lost while the request is in flight.
            quota: {
              units: reservation.units,
              ...(reservation.sharedAccountQuota && { shared_account_quota: true }),
              ...(admitted.lease.sharedQuotaBucket !== undefined && { shared_account_bucket: admitted.lease.sharedQuotaBucket }),
              quota_ttl_seconds: reservation.quotaTtlSeconds,
              lease_ttl_seconds: reservation.leaseTtlSeconds,
              lease_token: admitted.lease.leaseToken,
            },
          },
        });
        finishHandedOff = true;
      }
    } finally {
      if (!finishHandedOff) reservedFinishes--;
    }
  }
}
