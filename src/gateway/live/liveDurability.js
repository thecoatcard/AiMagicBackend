import { randomUUID } from 'node:crypto';
import {
  ADMISSION_STATES as STATE,
  claimAdmissionDispatch,
  claimAdmissionReservationAndDispatch,
  confirmAdmissionReservation,
  createOrGetAdmission,
  transitionAdmission,
} from '../../db/admissions.js';
import {
  acquireGatewayCredential,
  releaseGatewayCredential,
} from '../../db/credentials.js';
import { appendGatewayUsageEvent, gatewayUsageScope } from '../../db/gatewayUsageEvents.js';
import {
  appendLiveCheckpoint,
  createLiveSessionRecord,
  ensureLiveSessionIndexes,
  finishLiveSessionRecord,
} from '../../db/gatewayLiveSessions.js';
import { beginProviderAttempt, finishProviderAttempt } from '../../db/providerAttempts.js';
import { finalizeGatewayReservation, reserveGatewayQuota } from '../../redis/gatewayReservation.js';
import { ensureGatewayExecutionIndexes } from '../executionIndexes.js';
import { reportedCoatcardAppVersion } from '../reportedAppVersion.js';
import { credentialProductForPool } from '../sharedPoolProducts.js';

const ATTEMPT_NUMBER = 1;
const LEASE_SLACK_MS = 30_000;
const FINALIZATION_BUDGET_MS = 5_000;

const realDeps = {
  createOrGetAdmission, confirmAdmissionReservation, claimAdmissionDispatch,
  claimAdmissionReservationAndDispatch, transitionAdmission,
  reserveGatewayQuota, finalizeGatewayReservation, acquireGatewayCredential, releaseGatewayCredential,
  beginProviderAttempt, finishProviderAttempt, appendGatewayUsageEvent,
  createLiveSessionRecord, appendLiveCheckpoint, finishLiveSessionRecord,
  ensureIndexes: () => Promise.all([ensureGatewayExecutionIndexes(), ensureLiveSessionIndexes()]),
};

function mustTransition(result) {
  if (result.status !== 'transitioned') throw new Error('Gateway request state changed');
}

/**
 * Durable side of a Live session. admit() writes the admission, takes the
 * concurrency lease and credential lease, and persists the attempt before any
 * provider I/O. finalize() writes the one terminal event and releases both
 * leases exactly once. Dependencies are injectable for tests.
 */
export function createLiveDurability(overrides = {}) {
  const deps = { ...realDeps, ...overrides };
  const useCombinedClaim = !overrides.confirmAdmissionReservation && !overrides.claimAdmissionDispatch;
  const useParallelAttemptAndSession = !overrides.beginProviderAttempt;
  const finalizing = new Map();

  async function admit({ user, operation, model, tools, idempotencyKey, prepared, reportedAppVersion, signal }) {
    const { reservation, credentialId, limits } = prepared;
    const credentialPoolProduct = prepared.credentialPoolProduct ?? user.product;
    if (credentialPoolProduct !== user.product && credentialPoolProduct !== credentialProductForPool(user.product, 'enforce')) {
      throw new TypeError('Live credential pool does not match the approved product scope');
    }
    const leaseMs = limits.maxSessionMs + limits.ticketTtlMs + limits.upstreamCloseTimeoutMs + LEASE_SLACK_MS;
    if (!(reservation?.leaseTtlSeconds * 1000 >= leaseMs)) {
      throw new TypeError('reservation.leaseTtlSeconds must cover the full session lifetime');
    }
    const { credential_id: normalizedCredential } = gatewayUsageScope({
      accountEmail: user.email, product: user.product, operation, credentialId,
    });

    signal?.throwIfAborted();
    await deps.ensureIndexes();
    signal?.throwIfAborted();
    const { status, admission } = await deps.createOrGetAdmission({
      accountEmail: user.email, installationId: user.installationId, product: user.product,
      operation, idempotencyKey, payload: { live: true, model, tools },
    });
    const requestId = admission.request_id;
    if (status === 'replayed') return { status, requestId, state: admission.state };
    if (status === 'conflict') return { status, requestId };
    if (status !== 'created') throw new Error('Unexpected gateway admission result');
    const version = reportedCoatcardAppVersion(admission.product, reportedAppVersion);
    const report = version ? { reportedAppVersion: version } : {};

    let state = STATE.ADMITTED;
    let reservationLease;
    let credentialLease;
    let handle;
    try {
      signal?.throwIfAborted();
      const scope = {
        ...reservation,
        accountEmail: admission.account_email,
        installationId: admission.installation_id,
        product: admission.product,
        reservationId: requestId,
      };
      const reserved = await deps.reserveGatewayQuota(scope);
      if (!reserved.allowed) {
        mustTransition(await deps.transitionAdmission({ requestId, from: STATE.ADMITTED, to: STATE.CANCELLED }));
        return { status: 'denied', requestId, reason: reserved.reason };
      }
      reservationLease = { ...scope, leaseToken: reserved.leaseToken };
      signal?.throwIfAborted();
      const claim = async () => {
        if (useCombinedClaim) {
          mustTransition(await deps.claimAdmissionReservationAndDispatch({ requestId, leaseToken: reserved.leaseToken }));
          state = STATE.DISPATCHING;
          return;
        }
        mustTransition(await deps.confirmAdmissionReservation({ requestId, leaseToken: reserved.leaseToken }));
        state = STATE.RESERVED;
        signal?.throwIfAborted();
        mustTransition(await deps.claimAdmissionDispatch({ requestId, leaseToken: reserved.leaseToken }));
        state = STATE.DISPATCHING;
      };
      const [claimResult, credResult] = await Promise.allSettled([
        claim(),
        deps.acquireGatewayCredential({
          credentialId: normalizedCredential, product: credentialPoolProduct, ttlMs: leaseMs,
        }),
      ]);
      if (credResult.status === 'fulfilled') credentialLease = credResult.value;
      if (claimResult.status === 'rejected') throw claimResult.reason;
      if (credResult.status === 'rejected') throw credResult.reason;
      signal?.throwIfAborted();
      if (!credentialLease) {
        credentialLease = await deps.acquireGatewayCredential({
          product: credentialPoolProduct, ttlMs: leaseMs, excludeIds: [normalizedCredential],
        });
      }
      if (!credentialLease) {
        mustTransition(await deps.transitionAdmission({ requestId, from: STATE.DISPATCHING, to: STATE.CANCELLED }));
        await deps.finalizeGatewayReservation(reservationLease);
        return { status: 'unavailable', requestId };
      }
      signal?.throwIfAborted();
      let attempt;
      if (useParallelAttemptAndSession) {
        const attemptId = randomUUID();
        const [attemptResult, sessionResult] = await Promise.allSettled([
          deps.beginProviderAttempt({
            attemptId, requestId, attemptNumber: ATTEMPT_NUMBER, credentialId: credentialLease.credentialId,
            credentialLeaseToken: credentialLease.leaseToken,
          }),
          deps.createLiveSessionRecord({
            sessionId: requestId, attemptId, accountEmail: admission.account_email,
            installationId: admission.installation_id, product: admission.product, operation, model, ...report,
          }),
        ]);
        if (attemptResult.status === 'rejected') {
          if (sessionResult.status === 'fulfilled') {
            await deps.finishLiveSessionRecord({ sessionId: requestId, status: STATE.CANCELLED, reason: 'setup_failed' }).catch(() => {});
          }
          throw attemptResult.reason;
        }
        attempt = attemptResult.value;
        handle = {
          sessionId: requestId, requestId, attemptId: attempt.attempt_id, credentialId: credentialLease.credentialId,
          accountEmail: admission.account_email, installationId: admission.installation_id,
          product: admission.product, operation, model, tools, limits, ...report,
          ...(prepared.providerModel && { providerModel: prepared.providerModel }),
          reservationLease, credentialLease,
        };
        if (sessionResult.status === 'rejected') throw sessionResult.reason;
      } else {
        attempt = await deps.beginProviderAttempt({
          requestId, attemptNumber: ATTEMPT_NUMBER, credentialId: credentialLease.credentialId,
          credentialLeaseToken: credentialLease.leaseToken,
        });
        handle = {
          sessionId: requestId, requestId, attemptId: attempt.attempt_id, credentialId: credentialLease.credentialId,
          accountEmail: admission.account_email, installationId: admission.installation_id,
          product: admission.product, operation, model, tools, limits, ...report,
          ...(prepared.providerModel && { providerModel: prepared.providerModel }),
          reservationLease, credentialLease,
        };
        await deps.createLiveSessionRecord({
          sessionId: requestId, attemptId: attempt.attempt_id, accountEmail: admission.account_email,
          installationId: admission.installation_id, product: admission.product, operation, model, ...report,
        });
      }
      return { status: 'admitted', handle };
    } catch (error) {
      if (handle) {
        await finalize(handle, { status: 'CANCELLED', reason: 'setup_failed', usage: null }).catch(() => {});
      } else {
        // Nothing was dispatched, so it is safe to cancel and release.
        await deps.transitionAdmission({ requestId, from: state, to: STATE.CANCELLED }).catch(() => {});
        await Promise.allSettled([
          reservationLease && deps.finalizeGatewayReservation(reservationLease),
          credentialLease && deps.releaseGatewayCredential(credentialLease),
        ]);
      }
      throw error;
    }
  }

  /** Cumulative usage checkpoint. Throws if it could not be stored. */
  async function checkpoint(handle, sequence, usage, occurredAt = new Date()) {
    const result = await deps.appendLiveCheckpoint({
      sessionId: handle.sessionId, attemptId: handle.attemptId, sequence, usage, occurredAt,
    });
    return result.status;
  }

  function finalize(handle, { status, reason, usage, latencyMs = null }) {
    let pending = finalizing.get(handle.sessionId);
    if (!pending) {
      // Fence even the first persistence wait. An in-flight write may still
      // settle: report uncertainty without replaying or releasing its leases early.
      let deadline;
      pending = Promise.race([
        new Promise((_, reject) => {
          deadline = setTimeout(() => reject(Object.assign(
            new Error('Live finalization could not be confirmed'), { code: 'LIVE_FINALIZE_TIMEOUT' },
          )), FINALIZATION_BUDGET_MS);
        }),
        persistTerminal(handle, { status, reason, usage, latencyMs }),
      ]).finally(() => clearTimeout(deadline));
      finalizing.set(handle.sessionId, pending);
      // Keep the guard long enough to absorb any late duplicate call.
      setTimeout(() => finalizing.delete(handle.sessionId), 60_000).unref();
    }
    return pending;
  }

  async function persistTerminal(handle, { status, reason, usage, latencyMs }) {
    const event = await deps.appendGatewayUsageEvent({
      attemptId: handle.attemptId,
      requestId: handle.requestId,
      credentialId: handle.credentialId,
      accountEmail: handle.accountEmail,
      product: handle.product,
      operation: handle.operation,
      status,
      occurredAt: new Date(),
      latencyMs,
      retries: 0,
      usage: usage ?? null,
      ...(handle.reportedAppVersion && { reportedAppVersion: handle.reportedAppVersion }),
    });
    if (event.status !== 'created' && event.status !== 'replayed') throw new Error('Gateway usage write conflicted');
    const finished = await deps.finishProviderAttempt({ requestId: handle.requestId, attemptNumber: ATTEMPT_NUMBER, state: status });
    if (finished.status !== 'finished') throw new Error('Gateway attempt state changed');
    mustTransition(await deps.transitionAdmission({ requestId: handle.requestId, from: STATE.DISPATCHING, to: status }));
    await deps.finishLiveSessionRecord({ sessionId: handle.sessionId, status, reason });
    if (status === STATE.UNRESOLVED) return { status, released: false };
    // Exact-token leases: a repeated or late release cannot free someone else's lease.
    const releases = await Promise.all([
      deps.finalizeGatewayReservation(handle.reservationLease),
      deps.releaseGatewayCredential(handle.credentialLease),
    ]);
    return { status, released: releases.every(ok => ok === true) };
  }

  return { admit, checkpoint, finalize };
}
