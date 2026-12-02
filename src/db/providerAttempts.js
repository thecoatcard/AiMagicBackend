import { randomUUID } from 'crypto';
import { getDb } from './client.js';

const COLLECTION = 'gateway_provider_attempts';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const PROVIDER_ATTEMPT_STATES = Object.freeze({
  STARTED: 'STARTED',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  UNRESOLVED: 'UNRESOLVED',
  CANCELLED: 'CANCELLED',
});

const TERMINAL_STATES = new Set([
  PROVIDER_ATTEMPT_STATES.SUCCEEDED,
  PROVIDER_ATTEMPT_STATES.FAILED,
  PROVIDER_ATTEMPT_STATES.UNRESOLVED,
  PROVIDER_ATTEMPT_STATES.CANCELLED,
]);

function requireRequestId(requestId) {
  if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 100) {
    throw new TypeError('requestId is required');
  }
  return requestId;
}

function requireAttemptNumber(attemptNumber) {
  if (!Number.isInteger(attemptNumber) || attemptNumber < 1 || attemptNumber > 1000) {
    throw new TypeError('attemptNumber must be a positive integer');
  }
  return attemptNumber;
}

function normalizeUuid(value, field) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new TypeError(`${field} must be a UUID`);
  }
  return value.toLowerCase();
}

/**
 * Persists an attempt before provider I/O. Future dispatchers must call this
 * after moving an admission to DISPATCHING and before invoking an adapter.
 */
export async function beginProviderAttempt({ attemptId, requestId, attemptNumber, credentialId, credentialLeaseToken }) {
  const attempt = {
    attempt_id: attemptId === undefined ? randomUUID() : normalizeUuid(attemptId, 'attemptId'),
    request_id: requireRequestId(requestId),
    attempt_number: requireAttemptNumber(attemptNumber),
    credential_id: normalizeUuid(credentialId, 'credentialId'),
    ...(credentialLeaseToken !== undefined && {
      credential_lease_token: normalizeUuid(credentialLeaseToken, 'credentialLeaseToken'),
    }),
    state: PROVIDER_ATTEMPT_STATES.STARTED,
    created_at: new Date(),
    updated_at: new Date(),
  };
  const result = await (await getDb()).collection(COLLECTION).insertOne(
    attempt,
    { writeConcern: { w: 'majority' } },
  );
  if (!result.acknowledged) throw new Error('Provider attempt write was not acknowledged');
  return attempt;
}

/**
 * Finalizes an attempt exactly once. UNKNOWN or ambiguous provider outcomes
 * must be recorded as UNRESOLVED rather than automatically replayed.
 */
export async function finishProviderAttempt({ requestId, attemptNumber, state }) {
  const requestIdValue = requireRequestId(requestId);
  const attemptNumberValue = requireAttemptNumber(attemptNumber);
  if (!TERMINAL_STATES.has(state)) throw new TypeError('Invalid provider attempt terminal state');

  const attempt = await (await getDb()).collection(COLLECTION).findOneAndUpdate(
    { request_id: requestIdValue, attempt_number: attemptNumberValue, state: PROVIDER_ATTEMPT_STATES.STARTED },
    { $set: { state, updated_at: new Date(), finished_at: new Date() } },
    { returnDocument: 'after', includeResultMetadata: false, writeConcern: { w: 'majority' } },
  );
  if (!attempt?.attempt_id) return { status: 'not_found_or_already_finished' };
  return { status: 'finished', attempt };
}

export async function ensureProviderAttemptIndexes() {
  const collection = (await getDb()).collection(COLLECTION);
  await Promise.all([
    collection.createIndex({ request_id: 1, attempt_number: 1 }, { unique: true }),
    collection.createIndex({ state: 1, updated_at: 1 }),
    collection.createIndex({ request_id: 1, created_at: 1 }),
  ]);
}
