import { getDb } from '../db/client.js';
import { ADMISSION_STATES, expireGatewayRetryPlan, transitionAdmission } from '../db/admissions.js';
import { releaseGatewayCredential } from '../db/credentials.js';
import { finishProviderAttempt, PROVIDER_ATTEMPT_STATES } from '../db/providerAttempts.js';
import { finalizeGatewayReservation } from '../redis/gatewayReservation.js';
import { config } from '../config.js';
import { credentialProductForPool } from './sharedPoolProducts.js';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const READ_OPTIONS = { readConcern: { level: 'majority' }, readPreference: 'primary' };
const TERMINAL = new Set([
  ADMISSION_STATES.SUCCEEDED,
  ADMISSION_STATES.FAILED,
  ADMISSION_STATES.CANCELLED,
  ADMISSION_STATES.UNRESOLVED,
]);

function matchesEvent(event, eventId, request, attempt) {
  return event._id === eventId && event.attempt_id === attempt.attempt_id &&
    event.request_id === request.request_id && event.account_email === request.account_email &&
    event.product === request.product && event.operation === request.operation &&
    typeof event.credential_id === 'string' && UUID.test(event.credential_id) &&
    attempt.credential_id === event.credential_id &&
    TERMINAL.has(event.status);
}

function validAttempt(attempt, requestId) {
  return attempt.request_id === requestId && Number.isInteger(attempt.attempt_number) && attempt.attempt_number >= 1 &&
    typeof attempt.attempt_id === 'string' && UUID.test(attempt.attempt_id);
}

function validRequest(request, requestId) {
  return request.request_id === requestId && ['account_email', 'installation_id', 'product', 'operation']
    .every(field => typeof request[field] === 'string' && request[field].length > 0);
}

async function releaseReservation(request) {
  const leaseToken = request.reservation_lease_token;
  if (typeof leaseToken !== 'string' || !UUID.test(leaseToken)) {
    return false;
  }
  try {
    return await finalizeGatewayReservation({
      accountEmail: request.account_email,
      installationId: request.installation_id,
      product: request.product,
      reservationId: request.request_id,
      leaseToken,
    });
  } catch {
    // The durable outcome is settled. Redis will expire an unreleased lease.
    return false;
  }
}

async function releaseCredential(request, attempt) {
  const leaseToken = attempt.credential_lease_token;
  if (typeof leaseToken !== 'string' || !UUID.test(leaseToken)) return false;
  try {
    return await releaseGatewayCredential({
      credentialId: attempt.credential_id, leaseToken,
      product: credentialProductForPool(request.product, config.gatewaySharedPoolMode),
    });
  } catch {
    // The durable outcome is settled. MongoDB will allow reuse after expiry.
    return false;
  }
}

/**
 * Repairs split writes from the latest durable attempt. A failed attempt with
 * a planned retry cannot finalize the request while that retry is pending.
 * This path never invokes a provider or creates a replacement usage event.
 * The release flags describe acknowledged releases in this call, not whether
 * a lease was already absent. leaseReleased is true only if both were released.
 */
export async function reconcileGatewayRequest(requestId, { signal } = {}) {
  if (typeof requestId !== 'string' || !UUID.test(requestId)) {
    throw new TypeError('requestId must be a UUID');
  }
  const id = requestId.toLowerCase();
  const result = (status, details = {}) => ({ status, requestId: id, ...details });

  try {
    if (signal?.aborted) return result('cancelled');
    const db = await getDb();
    if (signal?.aborted) return result('cancelled');
    const readRequest = () => db.collection('gateway_requests').findOne({ request_id: id }, READ_OPTIONS);
    const readAttempt = () => db.collection('gateway_provider_attempts')
      .findOne({ request_id: id }, { ...READ_OPTIONS, sort: { attempt_number: -1 } });
    const request = await readRequest();
    if (signal?.aborted) return result('cancelled');
    if (!request) return result('not_found');
    if (!validRequest(request, id)) return result('inconsistent');
    if ([ADMISSION_STATES.ADMITTED, ADMISSION_STATES.RESERVED].includes(request.state)) {
      return result('not_ready');
    }
    if (request.state !== ADMISSION_STATES.DISPATCHING && !TERMINAL.has(request.state)) {
      return result('inconsistent');
    }

    const retryPlan = request.retry_plan;
    if (request.state === ADMISSION_STATES.DISPATCHING && retryPlan?.state === 'pending') {
      if (typeof retryPlan.token !== 'string' || !UUID.test(retryPlan.token) ||
          !(retryPlan.expires_at instanceof Date) || !Number.isFinite(retryPlan.expires_at.getTime())) return result('review_required');
      if (retryPlan.expires_at > new Date()) return result('not_ready');
      const expired = await expireGatewayRetryPlan({ requestId: id, token: retryPlan.token });
      if (signal?.aborted) return result('cancelled');
      return expired.status === 'transitioned'
        ? result('reconciled', { state: ADMISSION_STATES.UNRESOLVED, reason: 'retry_plan_expired', leaseReleased: false })
        : result('not_ready');
    }

    const attempt = await readAttempt();
    if (signal?.aborted) return result('cancelled');
    if (!attempt) return result('not_ready');
    if (!validAttempt(attempt, id)) return result('inconsistent');

    const eventId = `attempt-final:${attempt.attempt_id}`;
    const event = await db.collection('gateway_usage_events').findOne({ _id: eventId }, READ_OPTIONS);
    if (signal?.aborted) return result('cancelled');
    if (!event) return result('not_ready');
    if (!matchesEvent(event, eventId, request, attempt)) return result('inconsistent');
    if (event.retry_planned === true && request.state === ADMISSION_STATES.DISPATCHING) {
      // Old and fast-worker receipts have no pending fence. Age is sufficient
      // to flag a review, never to invent an outcome or release capacity.
      return result(event.occurred_at instanceof Date && Date.now() - event.occurred_at.getTime() >= 120_000
        ? 'review_required' : 'not_ready');
    }

    const state = event.status;
    if (request.state !== ADMISSION_STATES.DISPATCHING && request.state !== state) return result('inconsistent');
    if (attempt.state !== PROVIDER_ATTEMPT_STATES.STARTED && attempt.state !== state) return result('inconsistent');

    if (attempt.state === PROVIDER_ATTEMPT_STATES.STARTED) {
      const update = await finishProviderAttempt({ requestId: id, attemptNumber: attempt.attempt_number, state });
      if (signal?.aborted) return result('cancelled');
      const current = update.status === 'finished' ? update.attempt : await readAttempt();
      if (signal?.aborted) return result('cancelled');
      if (!current || !validAttempt(current, id) || current.attempt_id !== attempt.attempt_id ||
          current.credential_id !== attempt.credential_id ||
          current.credential_lease_token !== attempt.credential_lease_token) {
        return result('inconsistent');
      }
      if (current.state === PROVIDER_ATTEMPT_STATES.STARTED) return result('not_ready');
      if (current.state !== state) return result('inconsistent');
    }

    if (request.state === ADMISSION_STATES.DISPATCHING) {
      const update = await transitionAdmission({ requestId: id, from: ADMISSION_STATES.DISPATCHING, to: state });
      if (signal?.aborted) return result('cancelled');
      const current = update.status === 'transitioned' ? update.admission : await readRequest();
      if (signal?.aborted) return result('cancelled');
      if (!current || !validRequest(current, id) ||
          current.account_email !== request.account_email || current.product !== request.product ||
          current.operation !== request.operation || current.installation_id !== request.installation_id ||
          current.reservation_lease_token !== request.reservation_lease_token) {
        return result('inconsistent');
      }
      if (current.state === ADMISSION_STATES.DISPATCHING) return result('not_ready');
      if (current.state !== state) return result('inconsistent');
    }

    const [reservationReleased, credentialReleased] = state === ADMISSION_STATES.UNRESOLVED
      ? [false, false]
      : await Promise.all([releaseReservation(request), releaseCredential(request, attempt)]);
    return result('reconciled', { state, reservationReleased, credentialReleased,
      leaseReleased: reservationReleased && credentialReleased });
  } catch {
    return result('unavailable');
  }
}
