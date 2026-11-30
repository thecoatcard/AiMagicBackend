import {
  ADMISSION_STATES as STATE,
  claimAdmissionDispatch,
  confirmAdmissionReservation,
  createOrGetAdmission,
  transitionAdmission,
} from '../db/admissions.js';
import { appendGatewayUsageEvent, gatewayUsageScope, normalizeGatewayUsage } from '../db/gatewayUsageEvents.js';
import {
  acquireGatewayCredential,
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

const ATTEMPT_NUMBER = 1;

function assertTransition(result) {
  if (result.status !== 'transitioned') throw new Error('Gateway request state changed');
}

async function dispatchWithSignal(dispatch, context) {
  const signal = context.signal;
  let onAbort;
  const interrupted = new Promise((_, reject) => {
    onAbort = () => reject(new Error('Gateway dispatch interrupted'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    if (signal.aborted) return { status: STATE.CANCELLED };
    const invoke = async () => dispatch(context);
    const outcome = await Promise.race([invoke(), interrupted]);
    if (outcome?.status === STATE.SUCCEEDED || outcome?.status === STATE.FAILED) return outcome;
  } catch {
    // Once dispatched, transport, adapter and cancellation errors are ambiguous.
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  return { status: STATE.UNRESOLVED };
}

async function persistOutcome({ admission, attempt, credentialId, outcome, latencyMs }) {
  const requestId = admission.request_id;
  const event = await appendGatewayUsageEvent({
    attemptId: attempt.attempt_id,
    requestId,
    credentialId,
    accountEmail: admission.account_email,
    product: admission.product,
    operation: admission.operation,
    status: outcome.status,
    occurredAt: new Date(),
    latencyMs,
    retries: 0,
    usage: outcome.usage ?? null,
  });
  if (event.status !== 'created' && event.status !== 'replayed') throw new Error('Gateway usage write conflicted');

  const finished = await finishProviderAttempt({ requestId, attemptNumber: ATTEMPT_NUMBER, state: outcome.status });
  if (finished.status !== 'finished') throw new Error('Gateway attempt state changed');
  assertTransition(await transitionAdmission({ requestId, from: STATE.DISPATCHING, to: outcome.status }));
}

/**
 * Execute a single HTTP attempt for a server-authorized, normalized request.
 * The caller supplies server policy limits and a trusted credential ID. Mongo
 * fences use of that credential across independent Redis instances. The
 * adapter must honor the signal and resolve only after upstream work ends.
 * Ledger recovery uses the durable terminal event if a later write fails.
 */
export async function executeGatewayRequest({
  request, reservation, credentialId, maxProviderMs, signal, dispatch,
}) {
  const { credential_id: normalizedCredential } = gatewayUsageScope({ ...request, credentialId });
  if (!Number.isInteger(maxProviderMs) || maxProviderMs < 1 || maxProviderMs > 2_147_483_647) {
    throw new TypeError('maxProviderMs must be a valid timeout');
  }
  if (typeof dispatch !== 'function') throw new TypeError('A provider adapter is required');
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
  if (signal?.aborted) return { status: 'cancelled' };

  let requestId;
  let lease;
  let credentialLease;
  let providerMayHaveRun = false;
  let knownOutcomeCommitted = false;
  try {
    await ensureGatewayExecutionIndexes();
    const { status, admission } = await createOrGetAdmission(request);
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
    const reserved = await reserveGatewayQuota(scope);
    if (!reserved.allowed) {
      assertTransition(await transitionAdmission({ requestId, from: STATE.ADMITTED, to: STATE.CANCELLED }));
      return { status: 'denied', requestId, reason: reserved.reason };
    }
    const { leaseToken } = reserved;
    lease = { ...scope, leaseToken };
    assertTransition(await confirmAdmissionReservation({ requestId, leaseToken }));
    assertTransition(await claimAdmissionDispatch({ requestId, leaseToken }));
    credentialLease = await acquireGatewayCredential({
      credentialId: normalizedCredential, product: admission.product, ttlMs: maxProviderMs,
    });
    if (!credentialLease) {
      assertTransition(await transitionAdmission({ requestId, from: STATE.DISPATCHING, to: STATE.CANCELLED }));
      return { status: 'unavailable', requestId };
    }
    const attempt = await beginProviderAttempt({
      requestId, attemptNumber: ATTEMPT_NUMBER, credentialId: normalizedCredential,
      credentialLeaseToken: credentialLease.leaseToken,
    });
    const checkedAt = performance.now();
    const [quotaRemaining, credentialRemaining] = await Promise.all([
      getGatewayReservationRemainingMs(lease),
      getGatewayCredentialLeaseRemainingMs(credentialLease),
    ]);
    const remaining = Math.min(quotaRemaining, credentialRemaining) - Math.ceil(performance.now() - checkedAt);

    let outcome = { status: STATE.CANCELLED };
    let latencyMs = null;
    if (remaining > 0 && !signal?.aborted) {
      const timeout = AbortSignal.timeout(Math.min(maxProviderMs, remaining));
      const dispatchSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
      const started = performance.now();
      outcome = await dispatchWithSignal(context => {
        providerMayHaveRun = true;
        return dispatch(context);
      }, { requestId, attemptId: attempt.attempt_id, credentialId: normalizedCredential, credentialLease, signal: dispatchSignal });
      latencyMs = Math.ceil(performance.now() - started);
    }

    await persistOutcome({ admission, attempt, credentialId: normalizedCredential, outcome, latencyMs });
    knownOutcomeCommitted = outcome.status !== STATE.UNRESOLVED;
    if (outcome.status === STATE.SUCCEEDED) {
      const usage = normalizeGatewayUsage(outcome.usage);
      return { status: 'succeeded', requestId, value: outcome.value, ...(usage && { usage }) };
    }
    return { status: outcome.status.toLowerCase(), requestId };
  } catch {
    // Keep a claimed request fenced if a write may have failed after dispatch.
    const status = providerMayHaveRun ? 'unresolved' : 'unavailable';
    return requestId ? { status, requestId } : { status };
  } finally {
    if (!providerMayHaveRun || knownOutcomeCommitted) {
      // Exact-token leases expire independently if either store fails.
      const releases = [];
      if (lease) releases.push(finalizeGatewayReservation(lease));
      if (credentialLease) releases.push(releaseGatewayCredential(credentialLease));
      await Promise.allSettled(releases);
    }
  }
}
