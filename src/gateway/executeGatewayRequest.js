import { randomUUID } from 'node:crypto';
import {
  ADMISSION_STATES as STATE,
  claimAdmissionReservationAndDispatch,
  claimGatewayRetryPlan,
  stageGatewayRetryPlan,
  createOrGetAdmission,
  transitionAdmission,
} from '../db/admissions.js';
import { appendGatewayUsageEvent, gatewayUsageScope, normalizeGatewayUsage } from '../db/gatewayUsageEvents.js';
import {
  getGatewayCredentialLeaseRemainingMs,
  releaseGatewayCredential,
} from '../db/credentials.js';
import { beginProviderAttempt, finishProviderAttempt } from '../db/providerAttempts.js';
import {
  finalizeGatewayReservation,
  getGatewayReservationRemainingMs,
  reserveGatewayQuota,
} from '../redis/gatewayReservation.js';
import { ensureGatewayExecutionIndexes } from './executionIndexes.js';
import { sharedProviderPool } from './sharedProviderPool.js';
import { concurrencyWaitMs, waitForConcurrency } from './concurrencyWait.js';
import { planGatewayRetry } from './retryPlanning.js';

const MAX_ATTEMPTS = 9;

function assertTransition(result) {
  if (result.status !== 'transitioned') throw new Error('Gateway request state changed');
}

export async function dispatchWithSignal(dispatch, context, onMayHaveRun = () => {}) {
  const signal = context.signal;
  if (signal.aborted) return { status: STATE.CANCELLED };
  // Older/custom adapters are conservative by default. A trusted adapter can
  // explicitly enter preparation, then mark the precise send boundary.
  let phase = 'untracked';
  let acceptingDispatch = true;
  function beginProviderPreparation() {
    if (acceptingDispatch && phase === 'untracked') phase = 'preparation';
  }
  function markProviderDispatched() {
    signal.throwIfAborted();
    if (!acceptingDispatch) throw new Error('Gateway dispatch already ended');
    phase = 'dispatched';
    onMayHaveRun();
  }
  let onAbort;
  let observedUsage = null;
  let acceptingUsage = true;
  const observeUsage = (sample) => {
    if (!acceptingUsage || signal.aborted || sample?.source !== 'observed') return;
    try {
      const normalized = normalizeGatewayUsage(sample);
      observedUsage = Object.fromEntries(Object.entries(normalized).map(([key, value]) =>
        [key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()), value]));
    } catch { /* Invalid partial telemetry does not change the provider outcome. */ }
  };
  const interrupted = new Promise((_, reject) => {
    onAbort = () => reject(new Error('Gateway dispatch interrupted'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const invoke = async () => dispatch({ ...context, observeUsage, beginProviderPreparation, markProviderDispatched });
    const outcome = await Promise.race([invoke(), interrupted]);
    if (outcome?.status === STATE.SUCCEEDED || outcome?.status === STATE.FAILED) {
      // Do not trust a success receipt that conflicts with an adapter's own phase.
      if (outcome.status === STATE.SUCCEEDED && phase === 'preparation') phase = 'untracked';
      return outcome;
    }
  } catch {
    // Past the send boundary, transport, adapter and cancellation errors are ambiguous.
  } finally {
    acceptingUsage = false;
    acceptingDispatch = false;
    if (phase === 'untracked') onMayHaveRun();
    signal.removeEventListener('abort', onAbort);
  }
  if (phase === 'preparation') return {
    status: STATE.CANCELLED,
    ...(signal.reason?.name === 'TimeoutError' && { preparationDeadline: true }),
  };
  return { status: STATE.UNRESOLVED, ...(observedUsage && { usage: observedUsage }) };
}

async function persistOutcome({ admission, attempt, attemptNumber, credentialId, outcome, occurredAt, latencyMs, retryPlanned }) {
  const requestId = admission.request_id;
  // The immutable usage event is the recovery source of truth. Commit it
  // before making the mutable attempt terminal so reconciliation can safely
  // finish a partial write without inventing usage.
  const event = await appendGatewayUsageEvent({
    attemptId: attempt.attempt_id,
    requestId,
    credentialId,
    accountEmail: admission.account_email,
    ...(admission.usage_scope_version===1&&admission.usage_account_id&&{accountId:admission.usage_account_id,installationId:admission.installation_id,domain:'inference'}),
    product: admission.product,
    operation: admission.operation,
    status: outcome.status,
    occurredAt,
    latencyMs,
    retries: attemptNumber - 1,
    ...(retryPlanned && { retryPlanned: true }),
    usage: outcome.usage ?? null,
  });
  if (event.status !== 'created' && event.status !== 'replayed') throw new Error('Gateway usage write conflicted');
  const finished = await finishProviderAttempt({ requestId, attemptNumber, state: outcome.status });
  if (finished.status !== 'finished') throw new Error('Gateway attempt state changed');
}

// Lease cleanup runs after the response is ready. Leases expire on their own if a
// release fails. The set lets tests and shutdown wait for cleanup that is still running.
const pendingReleases = new Set();

function releaseInBackground(releases) {
  const task = Promise.allSettled(releases).finally(() => pendingReleases.delete(task));
  pendingReleases.add(task);
}

export async function flushGatewayReleases() {
  await Promise.allSettled([...pendingReleases]);
}

/**
 * Execute bounded, confirmed provider attempts under one authorized request.
 * Each attempt has its own credential lease and durable usage event. Only a
 * known failure before usable output may advance to another key or model.
 * Unknown outcomes stay fenced so the provider is never replayed blindly.
 */
export async function executeGatewayRequest({
  request, reservation, credentialId, maxProviderMs, signal, dispatch, retry, credentialExcludeIds = [], releaseConcurrencyOnDisconnect = false,
}) {
  const { credential_id: normalizedCredential } = gatewayUsageScope({ ...request, credentialId });
  if (!Number.isInteger(maxProviderMs) || maxProviderMs < 1 || maxProviderMs > 2_147_483_647) {
    throw new TypeError('maxProviderMs must be a valid timeout');
  }
  if (typeof dispatch !== 'function') throw new TypeError('A provider adapter is required');
  if (retry !== undefined && typeof retry !== 'function') throw new TypeError('retry must be a function');
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
  if (signal?.aborted) return { status: 'cancelled' };

  let requestId;
  let lease;
  let credentialLease;
  let providerMayHaveRun = false;
  let knownOutcomeCommitted = false;
  let disconnectedOutcomeCommitted = false;
  // Per stage milliseconds, logged once per request so slow stages are visible.
  const timing = { attempts: 0, providerAttemptsMs: [] };
  const begun = performance.now();
  let mark = begun;
  const lap = name => {
    const now = performance.now();
    timing[name] = (timing[name] ?? 0) + Math.round(now - mark);
    mark = now;
  };
  try {
    await ensureGatewayExecutionIndexes();
    mark = performance.now();
    const { status, admission } = await createOrGetAdmission(request);
    lap('admission');
    requestId = admission.request_id;
    if (status === 'replayed') return { status, requestId, state: admission.state };
    if (status === 'conflict') return { status, requestId };
    if (status !== 'created') throw new Error('Unexpected gateway admission result');

    const scope = {
      ...reservation,
      accountEmail: admission.account_email,
      installationId: admission.installation_id,
      product: admission.product,
      reservationId: requestId,
    };
    const concurrencyWaitUntil = Date.now() + concurrencyWaitMs(maxProviderMs, request);
    let reserved;
    while (true) {
      if (signal?.aborted) {
        reserved = { allowed: false, reason: 'cancelled' };
        break;
      }
      reserved = await reserveGatewayQuota(scope);
      if (reserved.allowed || reserved.reason !== 'concurrent' || Date.now() >= concurrencyWaitUntil) break;
      if (!await waitForConcurrency(signal, concurrencyWaitUntil - Date.now())) {
        reserved = { allowed: false, reason: signal?.aborted ? 'cancelled' : 'concurrent' };
        break;
      }
    }
    lap('reserve');
    if (!reserved.allowed) {
      assertTransition(await transitionAdmission({ requestId, from: STATE.ADMITTED, to: STATE.CANCELLED }));
      if (reserved.reason === 'cancelled') return { status: 'cancelled' };
      return { status: 'denied', requestId, reason: reserved.reason };
    }
    const { leaseToken } = reserved;
    lease = { ...scope, leaseToken };
    // The first key lease does not depend on the admission state write, so it is taken
    // while that write runs. One database round trip less before the provider call.
    const takeLease = (credentialId, excludeIds = []) => sharedProviderPool.acquire({
      credentialId, product: admission.product, ttlMs: maxProviderMs,
      ...(excludeIds.length && { excludeIds }),
    });
    const firstWanted = gatewayUsageScope({ ...request, credentialId: normalizedCredential }).credential_id;
    const firstLease = takeLease(firstWanted, credentialExcludeIds);
    try {
      // One write records the reservation and claims dispatch: one round trip, not two.
      assertTransition(await claimAdmissionReservationAndDispatch({ requestId, leaseToken }));
    } catch (error) {
      // The request will not run, so a lease taken in the meantime goes back at once.
      firstLease.then(taken => taken && releaseInBackground([releaseGatewayCredential(taken)]), () => {});
      throw error;
    }
    lap('claim');
    let candidate = { credentialId: normalizedCredential, dispatch };
    let retryPlanToken;
    for (let attemptNumber = 1; attemptNumber <= MAX_ATTEMPTS; attemptNumber++) {
      timing.attempts = attemptNumber;
      mark = performance.now();
      const wantedCredential = gatewayUsageScope({ ...request, credentialId: candidate.credentialId }).credential_id;
      credentialLease = attemptNumber === 1 ? await firstLease : await takeLease(wantedCredential, candidate.credentialExcludeIds);
      if (!credentialLease) {
        const finalState = attemptNumber === 1 ? STATE.CANCELLED : STATE.FAILED;
        assertTransition(await transitionAdmission({ requestId, from: STATE.DISPATCHING, to: finalState }));
        knownOutcomeCommitted = true;
        return { status: attemptNumber === 1 ? 'unavailable' : 'failed', requestId };
      }
      const candidateCredential = credentialLease.credentialId;
      lap('lease');
      // The attempt record and the lease checks do not depend on each other.
      const checkedAt = performance.now();
      const [attempt, [quotaRemaining, credentialRemaining]] = await Promise.all([
        beginProviderAttempt({
          requestId, attemptNumber, credentialId: candidateCredential,
          credentialLeaseToken: credentialLease.leaseToken,
        }),
        Promise.all([
          getGatewayReservationRemainingMs(lease),
          getGatewayCredentialLeaseRemainingMs(credentialLease),
        ]),
      ]);
      if (retryPlanToken) {
        // A recovery sweep can expire an abandoned plan. Only a successful
        // compare-and-set claim permits this loop to reach provider work.
        assertTransition(await claimGatewayRetryPlan({ requestId, token: retryPlanToken, attemptNumber }));
        retryPlanToken = undefined;
      }
      const remaining = Math.min(quotaRemaining, credentialRemaining) - Math.ceil(performance.now() - checkedAt);
      lap('prepare');

      let outcome = { status: STATE.CANCELLED };
      let latencyMs = null;
      let attemptDeadlineAtMs;
      if (remaining > 0 && !signal?.aborted) {
        const dispatchBudgetMs = Math.min(maxProviderMs, remaining);
        const started = performance.now();
        attemptDeadlineAtMs = started + dispatchBudgetMs;
        const timeout = AbortSignal.timeout(dispatchBudgetMs);
        const dispatchSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
        outcome = await dispatchWithSignal(candidate.dispatch,
          { requestId, attemptId: attempt.attempt_id, credentialId: candidateCredential, credentialLease,
            signal: dispatchSignal, deadlineAtMs: started + dispatchBudgetMs },
          () => { providerMayHaveRun = true; });
        latencyMs = Math.ceil(performance.now() - started);
        lap('provider');
      }

      // Freeze accounting time when the provider attempt completes, before
      // asynchronous retry selection can carry it into another UTC day.
      const occurredAt = new Date();
      timing.providerAttemptsMs.push(latencyMs);
      let next = null;
      if (outcome.status === STATE.FAILED && outcome.retryable === true && retry && attemptNumber < MAX_ATTEMPTS && !signal?.aborted) {
        next = await planGatewayRetry(retry, {
          attemptNumber, providerStatus: outcome.providerStatus, providerErrorClass: outcome.providerErrorClass,
          providerRateScope: outcome.providerRateScope, credentialId: candidateCredential,
          ...(outcome.retryReason && { retryReason: outcome.retryReason }),
        }, { deadlineAtMs: attemptDeadlineAtMs, signal });
      }
      lap('retrySelection');
      if (next) {
        retryPlanToken = randomUUID();
        assertTransition(await stageGatewayRetryPlan({
          requestId, token: retryPlanToken, priorAttemptId: attempt.attempt_id, attemptNumber: attemptNumber + 1,
        }));
      }
      await persistOutcome({ admission, attempt, attemptNumber, credentialId: candidateCredential, outcome, occurredAt, latencyMs,
        retryPlanned: Boolean(next) });
      lap('persist');
      if (next) {
        await releaseGatewayCredential(credentialLease);
        credentialLease = null;
        candidate = next;
        continue;
      }
      assertTransition(await transitionAdmission({ requestId, from: STATE.DISPATCHING, to: outcome.status,
        ...(admission.recovery_account_id&&outcome.status===STATE.SUCCEEDED&&outcome.recoveryProof&&{recoveryAccountId:admission.recovery_account_id,recoveryProof:outcome.recoveryProof}) }));
      lap('finish');
      knownOutcomeCommitted = outcome.status !== STATE.UNRESOLVED;
      disconnectedOutcomeCommitted = outcome.status === STATE.UNRESOLVED &&
        releaseConcurrencyOnDisconnect && signal?.aborted === true;
      if (outcome.status === STATE.SUCCEEDED) {
        const usage = normalizeGatewayUsage(outcome.usage);
        return { status: 'succeeded', requestId, value: outcome.value, ...(usage && { usage }),
          ...(outcome.finishReason === 'MAX_TOKENS' && { finishReason: 'MAX_TOKENS' }),
          ...(admission.recovery_account_id&&outcome.recoveryProof&&{recoveryProof:outcome.recoveryProof}) };
      }
      return { status: outcome.preparationDeadline ? 'unavailable' : outcome.status.toLowerCase(), requestId, ...(outcome.status === STATE.FAILED && outcome.partialProviderFailure === true && { partialProviderFailure: true }) };
    }
  } catch {
    // Keep a claimed request fenced if a write may have failed after dispatch.
    const status = providerMayHaveRun ? 'unresolved' : 'unavailable';
    return requestId ? { status, requestId } : { status };
  } finally {
    if (requestId) console.info('[gateway] timing', { requestId, totalMs: Math.round(performance.now() - begun), ...timing });
    // Keep the provider lease fenced for an unknown outcome, even when an
    // explicit stream disconnect lets us reuse the caller's concurrency slot.
    const safeToRelease = !providerMayHaveRun || knownOutcomeCommitted;
    const releases = [];
    if (lease && (safeToRelease || disconnectedOutcomeCommitted)) releases.push(finalizeGatewayReservation(lease));
    if (credentialLease && safeToRelease) releases.push(releaseGatewayCredential(credentialLease));
    if (releases.length) releaseInBackground(releases);
  }
}
