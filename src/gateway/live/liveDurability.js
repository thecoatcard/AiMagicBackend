import { randomUUID } from 'node:crypto';
import { getDb } from '../../db/client.js';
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

const FINALIZATION_REPLAY_MS = 60_000;

class LiveFinalizationConflict extends Error {
  constructor(message) {
    super(message);
    this.retryable = false;
  }
}

async function readTerminalMatch(collection, filter) {
  return Boolean(await (await getDb()).collection(collection).findOne(filter, {
    readConcern: { level: 'majority' }, readPreference: 'primary', projection: { _id: 1 },
  }));
}

const realDeps = {
  createOrGetAdmission, confirmAdmissionReservation, claimAdmissionDispatch,
  claimAdmissionReservationAndDispatch, transitionAdmission,
  reserveGatewayQuota, finalizeGatewayReservation, acquireGatewayCredential, releaseGatewayCredential,
  beginProviderAttempt, finishProviderAttempt, appendGatewayUsageEvent,
  createLiveSessionRecord, appendLiveCheckpoint, finishLiveSessionRecord, readTerminalMatch,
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
  const byHandle = new WeakMap();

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
      ...(user.usageAccountId&&{usageAccountId:user.usageAccountId}),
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
          ...(admission.usage_scope_version===1&&{usageAccountId:admission.usage_account_id}),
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
          ...(admission.usage_scope_version===1&&{usageAccountId:admission.usage_account_id}),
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
    const sessionId = handle.sessionId;
    let entry = byHandle.get(handle) ?? finalizing.get(sessionId);
    if (!entry) {
      // Only the first terminal proposal decides immutable usage. Keep the time as a primitive
      // and pass a fresh Date to the writer, even after an ambiguous write or a later stage failure.
      const event = Object.freeze({
        attemptId: handle.attemptId, requestId: handle.requestId, credentialId: handle.credentialId,
        accountEmail: handle.accountEmail, product: handle.product, operation: handle.operation,
        ...(handle.usageAccountId&&{accountId:handle.usageAccountId,installationId:handle.installationId,domain:'inference'}),
        status, latencyMs, retries: 0, usage: usage == null ? null : Object.freeze({ ...usage }),
        ...(handle.reportedAppVersion && { reportedAppVersion: handle.reportedAppVersion }),
      });
      entry = { event, reason, time: Date.now(), attemptWritten: false, admissionWritten: false,
        sessionWritten: false, releases: {}, pending: null, timer: null };
    }
    if (entry.event.attemptId !== handle.attemptId || entry.event.requestId !== handle.requestId ||
        entry.event.credentialId !== handle.credentialId || entry.event.accountEmail !== handle.accountEmail ||
        entry.event.product !== handle.product || entry.event.operation !== handle.operation||entry.event.accountId!==handle.usageAccountId||(handle.usageAccountId&&entry.event.installationId!==handle.installationId)) {
      return Promise.reject(new Error('Gateway live handle identity changed'));
    }
    byHandle.set(handle, entry);
    if (entry.pending) return entry.wait;
    finalizing.set(sessionId, entry);
    const expire = () => {
      clearTimeout(entry.timer);
      // Copied handles can still join a late replay briefly; retaining a live original handle
      // keeps its frozen identity through the WeakMap without retaining completed sessions.
      entry.timer = setTimeout(() => {
        if (finalizing.get(sessionId) === entry) finalizing.delete(sessionId);
      }, FINALIZATION_REPLAY_MS);
      entry.timer.unref?.();
    };
    clearTimeout(entry.timer);
    entry.pending = Promise.resolve().then(() => persistTerminal(handle, entry)).then(
      value => { expire(); return value; },
      error => {
        if (!(error instanceof LiveFinalizationConflict)) entry.pending = null;
        expire();
        throw error;
      },
    );
    // A timed-out waiter must not start a second write while this write may still settle.
    let deadline;
    entry.wait = Promise.race([
      entry.pending,
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(Object.assign(
          new Error('Live finalization could not be confirmed'),
          { code: 'LIVE_FINALIZE_TIMEOUT', retryable: false },
        )), FINALIZATION_BUDGET_MS);
      }),
    ]).finally(() => clearTimeout(deadline));
    return entry.wait;
  }

  async function persistTerminal(handle, entry) {
    const { status } = entry.event;
    const { reason } = entry;
    const event = await deps.appendGatewayUsageEvent({ ...entry.event, occurredAt: new Date(entry.time) });
    if (event.status === 'conflict') throw new LiveFinalizationConflict('Gateway usage write conflicted');
    if (event.status !== 'created' && event.status !== 'replayed') throw new Error('Gateway usage write failed');
    if (!entry.attemptWritten) {
      const finished = await deps.finishProviderAttempt({ requestId: handle.requestId, attemptNumber: ATTEMPT_NUMBER, state: status });
      if (finished.status !== 'finished' && !await deps.readTerminalMatch('gateway_provider_attempts', {
        request_id: handle.requestId, attempt_id: handle.attemptId, attempt_number: ATTEMPT_NUMBER,
        credential_id: handle.credentialId, credential_lease_token: handle.credentialLease.leaseToken, state: status,
      })) throw new LiveFinalizationConflict('Gateway attempt state changed');
      entry.attemptWritten = true;
    }
    if (!entry.admissionWritten) {
      const transitioned = await deps.transitionAdmission({ requestId: handle.requestId, from: STATE.DISPATCHING, to: status });
      if (transitioned.status !== 'transitioned' && !await deps.readTerminalMatch('gateway_requests', {
        request_id: handle.requestId, account_email: handle.accountEmail, installation_id: handle.installationId,
        ...(handle.usageAccountId&&{usage_account_id:handle.usageAccountId,usage_scope_version:1}),
        product: handle.product, operation: handle.operation,
        reservation_lease_token: handle.reservationLease.leaseToken, state: status,
      })) throw new LiveFinalizationConflict('Gateway request state changed');
      entry.admissionWritten = true;
    }
    if (!entry.sessionWritten) {
      const finished = await deps.finishLiveSessionRecord({ sessionId: handle.sessionId, status, reason });
      if (finished.status !== 'finished') {
        const same = await deps.readTerminalMatch('gateway_live_sessions', {
          _id: handle.sessionId, attempt_id: handle.attemptId, account_email: handle.accountEmail,
          installation_id: handle.installationId, product: handle.product, operation: handle.operation,
          state: status, close_reason: reason,
        });
        // Setup can fail before a Live row exists. Keep the original cancellation/release
        // behavior when the row is genuinely absent, but not when a contradictory row exists.
        if (!same && (reason !== 'setup_failed' || await deps.readTerminalMatch('gateway_live_sessions', { _id: handle.sessionId }))) {
          throw new LiveFinalizationConflict('Gateway live session state changed');
        }
      }
      entry.sessionWritten = true;
    }
    if (status === STATE.UNRESOLVED) return { status, released: false };
    // Retry only a lease release that threw; preserve confirmed release results across stages.
    const release = async (kind, run) => {
      if (!Object.hasOwn(entry.releases, kind)) entry.releases[kind] = await run();
    };
    const releases = await Promise.allSettled([
      release('reservation', () => deps.finalizeGatewayReservation(handle.reservationLease)),
      release('credential', () => deps.releaseGatewayCredential(handle.credentialLease)),
    ]);
    const failed = releases.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    return { status, released: entry.releases.reservation === true && entry.releases.credential === true };
  }

  return { admit, checkpoint, finalize };
}
