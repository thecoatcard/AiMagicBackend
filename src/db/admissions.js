import { createHash, randomUUID } from 'crypto';
import { getDb } from './client.js';
import {RECOVERY_ACCOUNT,validRecoveryProof} from '../gateway/recoveryContract.js';
import {validAccountId} from '../gateway/accountAdmissionContract.js';

const COLLECTION = 'gateway_requests';

export const ADMISSION_STATES = Object.freeze({
  ADMITTED: 'ADMITTED',
  RESERVED: 'RESERVED',
  DISPATCHING: 'DISPATCHING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  UNRESOLVED: 'UNRESOLVED',
  CANCELLED: 'CANCELLED',
});

const TRANSITIONS = new Map([
  [ADMISSION_STATES.ADMITTED, new Set([ADMISSION_STATES.CANCELLED])],
  [ADMISSION_STATES.RESERVED, new Set([ADMISSION_STATES.CANCELLED])],
  [ADMISSION_STATES.DISPATCHING, new Set([
    ADMISSION_STATES.SUCCEEDED,
    ADMISSION_STATES.FAILED,
    ADMISSION_STATES.UNRESOLVED,
    ADMISSION_STATES.CANCELLED,
  ])],
]);

function requireString(value, name, maxLength) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new TypeError(`${name} is required`);
  }
  return value;
}

function canonicalize(value, seen = new WeakSet()) {
  if (value === null) return 'null';

  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('Payload must contain only JSON values');
      return JSON.stringify(value);
    case 'object': {
      if (seen.has(value)) throw new TypeError('Payload must not contain cycles');
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          const items = [];
          for (let index = 0; index < value.length; index++) {
            if (!Object.hasOwn(value, index)) throw new TypeError('Payload must not contain sparse arrays');
            items.push(canonicalize(value[index], seen));
          }
          return `[${items.join(',')}]`;
        }
        if (Object.getPrototypeOf(value) !== Object.prototype) {
          throw new TypeError('Payload must contain only plain JSON objects');
        }
        return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalize(value[key], seen)}`).join(',')}}`;
      } finally {
        seen.delete(value);
      }
    }
    default:
      throw new TypeError('Payload must contain only JSON values');
  }
}

/**
 * Produces a stable SHA-256 digest for a JSON request body. Object key order
 * does not affect the result; array order intentionally does.
 */
export function canonicalPayloadHash(payload) {
  return createHash('sha256').update(canonicalize(payload)).digest('hex');
}

function identity({ accountEmail, installationId, product, operation, idempotencyKey }) {
  return {
    account_email: requireString(accountEmail, 'accountEmail', 320).toLowerCase(),
    installation_id: requireString(installationId, 'installationId', 200),
    product: requireString(product, 'product', 100),
    operation: requireString(operation, 'operation', 100),
    idempotency_key: requireString(idempotencyKey, 'idempotencyKey', 512),
  };
}

function recoveryBinding(input){
  if(input.recoveryAccountId===undefined)return {};
  if(!RECOVERY_ACCOUNT.test(input.recoveryAccountId)||input.product!=='flow'||input.operation!=='flow_chat')throw new TypeError('Invalid recovery binding');
  return {recovery_account_id:input.recoveryAccountId,recovery_version:1};
}
function boundUsage(input){
  if(input.usageAccountId===undefined)return {};
  if(!validAccountId(input.usageAccountId)||input.recoveryAccountId!==undefined&&input.recoveryAccountId!==input.usageAccountId)throw new TypeError('Invalid verified usage identity');
  return {usage_account_id:input.usageAccountId,usage_scope_version:1};
}
function recoveryMatches(input,record){
  const b=recoveryBinding(input),u=boundUsage(input);return record.recovery_account_id===b.recovery_account_id&&record.recovery_version===b.recovery_version&&record.usage_account_id===u.usage_account_id&&record.usage_scope_version===u.usage_scope_version;
}
function isDuplicateKeyError(error) {
  return error?.code === 11000 || error?.codeName === 'DuplicateKey';
}

/**
 * Creates the durable record that must exist before a future gateway provider
 * dispatch. A matching retry returns the first admission; a changed payload
 * with the same scoped key is an explicit conflict.
 */
export async function createOrGetAdmission(input) {
  const scope = identity(input);
  const payloadHash = canonicalPayloadHash(input.payload);
  const admission = {
    request_id: randomUUID(),
    ...scope,
    ...recoveryBinding(input),
    ...boundUsage(input),
    ...(input.apiKeyId && { api_key_id: requireString(input.apiKeyId, 'apiKeyId', 100) }),
    payload_hash: payloadHash,
    state: ADMISSION_STATES.ADMITTED,
    created_at: new Date(),
    updated_at: new Date(),
  };
  const collection = (await getDb()).collection(COLLECTION);

  try {
    const inserted = await collection.insertOne(admission, { writeConcern: { w: 'majority' } });
    if (!inserted.acknowledged) throw new Error('Gateway admission write was not acknowledged');
    return { status: 'created', admission };
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
  }

  const existing = await collection.findOne(scope, {
    readConcern: { level: 'majority' },
    readPreference: 'primary',
  });
  if (!existing) {
    throw new Error('Duplicate gateway admission is not majority committed');
  }
  if(!recoveryMatches(input,existing))return {status:'conflict',admission:{request_id:null}};
  if (existing.payload_hash !== payloadHash) return { status: 'conflict', admission: existing };
  return { status: 'replayed', admission: existing };
}

/** Read a scoped replay receipt without reserving capacity or changing admission state. */
export async function findGatewayAdmissionReplay(input) {
  const scope = identity(input);
  const collection = (await getDb()).collection(COLLECTION);
  const existing = await collection.findOne(scope, {
    projection: { _id: 0, request_id: 1, payload_hash: 1, state: 1, created_at: 1, recovery_account_id:1,recovery_version:1,usage_account_id:1,usage_scope_version:1 },
    readConcern: { level: 'majority' }, readPreference: 'primary', timeoutMS: 2000,
  });
  if (!existing) return null;
  if(!recoveryMatches(input,existing))return {status:'conflict',requestId:null};
  const requestId = existing.request_id;
  return existing.payload_hash === canonicalPayloadHash(input.payload)
    ? { status: 'replayed', requestId, state: existing.state, createdAt: existing.created_at }
    : { status: 'conflict', requestId };
}

/** Import a verified, already accepted old fast-path receipt without authorizing dispatch. */
export async function adoptGatewayFastReceipt(input, receipt) {
  if(input.recoveryAccountId!==undefined||input.usageAccountId!==undefined)throw new Error("An unbound legacy receipt cannot be upgraded.");
  const scope = identity(input);
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(receipt?.requestId ?? '') ||
      !/^[a-f0-9]{64}$/.test(receipt?.payloadHash ?? '') ||
      !Object.values(ADMISSION_STATES).includes(receipt?.state) ||
      !Number.isSafeInteger(receipt?.createdMs) || receipt.createdMs <= 0 || receipt.createdMs > Date.now() + 60_000) {
    throw new Error('Existing fast admission lacks durable identity evidence');
  }
  const admission = {
    ...scope,
    ...(input.apiKeyId && { api_key_id: requireString(input.apiKeyId, 'apiKeyId', 100) }),
    request_id: receipt.requestId, payload_hash: receipt.payloadHash, state: receipt.state,
    created_at: new Date(receipt.createdMs), updated_at: new Date(), imported_fast_receipt: true,
  };
  const collection = (await getDb()).collection(COLLECTION);
  try {
    const result = await collection.insertOne(admission, { writeConcern: { w: 'majority' }, timeoutMS: 3000 });
    if (!result.acknowledged) throw new Error('Fast admission import was not acknowledged');
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const original = await collection.findOne(scope, {
      readConcern: { level: 'majority' }, readPreference: 'primary', timeoutMS: 3000,
    });
    if (!original || !recoveryMatches(input,original) || original.request_id !== admission.request_id || original.payload_hash !== admission.payload_hash) {
      throw new Error('Admission stores disagree');
    }
    return original;
  }
  return admission;
}

/** Only discard an admission that never obtained permission to dispatch. */
export async function discardUnclaimedAdmission(requestId) {
  const collection = (await getDb()).collection(COLLECTION);
  const result = await collection.deleteOne({
    request_id: requireString(requestId, 'requestId', 100),
    state: ADMISSION_STATES.ADMITTED,
  }, { writeConcern: { w: 'majority' } });
  if (!result?.acknowledged) throw new Error('Gateway admission removal was not acknowledged');
}

async function updateAdmission(filter, fields) {
  const collection = (await getDb()).collection(COLLECTION);
  const result = await collection.findOneAndUpdate(
    filter,
    { $set: { ...fields, updated_at: new Date() } },
    { returnDocument: 'after', includeResultMetadata: true, writeConcern: { w: 'majority' } },
  );
  if (result?.ok !== 1) throw new Error('Gateway admission transition was not acknowledged');
  if (!result.value) return { status: 'not_found_or_state_changed' };
  return { status: 'transitioned', admission: result.value };
}

/** Records a fresh Redis reservation before a dispatcher can claim the request. */
export async function confirmAdmissionReservation({ requestId, leaseToken }) {
  return updateAdmission(
    { request_id: requireString(requestId, 'requestId', 100), state: ADMISSION_STATES.ADMITTED },
    {
      state: ADMISSION_STATES.RESERVED,
      reservation_lease_token: requireString(leaseToken, 'leaseToken', 36),
      reserved_at: new Date(),
    },
  );
}

/**
 * Grants one dispatch claim for the recorded lease. The dispatcher must also
 * verify live Redis lease expiry and persist the attempt before provider I/O.
 */
export async function claimAdmissionDispatch({ requestId, leaseToken }) {
  return updateAdmission(
    {
      request_id: requireString(requestId, 'requestId', 100),
      state: ADMISSION_STATES.RESERVED,
      reservation_lease_token: requireString(leaseToken, 'leaseToken', 36),
    },
    { state: ADMISSION_STATES.DISPATCHING, dispatch_claimed_at: new Date() },
  );
}

/**
 * Atomically records a fresh Redis reservation and claims dispatch in one write.
 * Used when reservation confirmation and dispatch claim happen back-to-back.
 */
export async function claimAdmissionReservationAndDispatch({ requestId, leaseToken }) {
  const now = new Date();
  return updateAdmission(
    { request_id: requireString(requestId, 'requestId', 100), state: ADMISSION_STATES.ADMITTED },
    {
      state: ADMISSION_STATES.DISPATCHING,
      reservation_lease_token: requireString(leaseToken, 'leaseToken', 36),
      reserved_at: now,
      dispatch_claimed_at: now,
    },
  );
}

const RETRY_HANDOFF_MS = 15_000;

async function changeRetryFence(filter, fields) {
  const collection = (await getDb()).collection(COLLECTION);
  const result = await collection.findOneAndUpdate(filter,
    [{ $set: { ...fields, updated_at: '$$NOW' } }], {
      returnDocument: 'after', includeResultMetadata: true,
      writeConcern: { w: 'majority' }, timeoutMS: 3000,
    });
  if (result?.ok !== 1) throw new Error('Gateway retry fence not acknowledged');
  return result.value ? { status: 'transitioned', admission: result.value } : { status: 'not_found_or_state_changed' };
}

export async function stageGatewayRetryPlan({ requestId, token, priorAttemptId, attemptNumber }) {
  if (!Number.isSafeInteger(attemptNumber) || attemptNumber < 2) throw new TypeError('Invalid retry attempt');
  return changeRetryFence({
    request_id: requireString(requestId, 'requestId', 100), state: ADMISSION_STATES.DISPATCHING,
    'retry_plan.state': { $ne: 'pending' },
  }, { retry_plan: {
    token: { $literal: requireString(token, 'token', 36) },
    prior_attempt_id: { $literal: requireString(priorAttemptId, 'priorAttemptId', 36) },
    attempt_number: attemptNumber, state: 'pending',
    expires_at: { $dateAdd: { startDate: '$$NOW', unit: 'millisecond', amount: RETRY_HANDOFF_MS } },
  } });
}

export async function claimGatewayRetryPlan({ requestId, token, attemptNumber }) {
  return changeRetryFence({
    request_id: requireString(requestId, 'requestId', 100), state: ADMISSION_STATES.DISPATCHING,
    'retry_plan.token': requireString(token, 'token', 36), 'retry_plan.state': 'pending',
    'retry_plan.attempt_number': attemptNumber, $expr: { $gt: ['$retry_plan.expires_at', '$$NOW'] },
  }, { 'retry_plan.state': 'claimed', 'retry_plan.claimed_at': '$$NOW' });
}

export async function expireGatewayRetryPlan({ requestId, token }) {
  return changeRetryFence({
    request_id: requireString(requestId, 'requestId', 100), state: ADMISSION_STATES.DISPATCHING,
    'retry_plan.token': requireString(token, 'token', 36), 'retry_plan.state': 'pending',
    $expr: { $lte: ['$retry_plan.expires_at', '$$NOW'] },
  }, { state: ADMISSION_STATES.UNRESOLVED,
    'retry_plan.state': 'expired', 'retry_plan.expired_at': '$$NOW', unresolved_reason: 'retry_plan_expired',
  });
}

/** Cancels a pending admission or records a terminal outcome after a claim. */
export async function transitionAdmission({ requestId, from, to,recoveryAccountId,recoveryProof }) {
  const id = requireString(requestId, 'requestId', 100);
  if (!TRANSITIONS.get(from)?.has(to)) throw new TypeError('Invalid admission state transition');
  if(recoveryProof!==undefined){
    if(to!==ADMISSION_STATES.SUCCEEDED||!RECOVERY_ACCOUNT.test(recoveryAccountId??'')||!validRecoveryProof(recoveryProof))throw new TypeError('Invalid recovery output proof');
    return updateAdmission({request_id:id,state:from,recovery_account_id:recoveryAccountId,recovery_version:1},{state:to,recovery_output_proof:recoveryProof});
  }
  return updateAdmission({ request_id: id, state: from }, { state: to });
}

/** Pages older dispatch claims for recovery without changing their state. */
export async function listGatewayReconciliationCandidates({ before, limit, after = null }) {
  if (!(before instanceof Date) || !Number.isFinite(before.getTime())) {
    throw new TypeError('before must be a valid Date');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError('limit must be an integer between 1 and 100');
  }

  const filter = { state: ADMISSION_STATES.DISPATCHING, updated_at: { $lt: before } };
  if (after !== null) {
    const { updatedAt, requestId } = after;
    if (!(updatedAt instanceof Date) || !Number.isFinite(updatedAt.getTime()) || updatedAt >= before) {
      throw new TypeError('after.updatedAt must be a valid Date before the cutoff');
    }
    const id = requireString(requestId, 'after.requestId', 100);
    filter.$or = [
      { updated_at: { $gt: updatedAt } },
      { updated_at: updatedAt, request_id: { $gt: id } },
    ];
  }

  const collection = (await getDb()).collection(COLLECTION);
  const rows = await collection.find(filter, {
    projection: { _id: 0, request_id: 1, updated_at: 1 },
    readConcern: { level: 'majority' },
    readPreference: 'primary',
    maxTimeMS: 3000,
  }).sort({ updated_at: 1, request_id: 1 }).limit(limit + 1).toArray();
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    requestIds: page.map(row => row.request_id),
    nextCursor: rows.length > limit ? { updatedAt: last.updated_at, requestId: last.request_id } : null,
  };
}

export async function ensureAdmissionIndexes() {
  const collection = (await getDb()).collection(COLLECTION);
  await Promise.all([
    collection.createIndex({ request_id: 1 }, { unique: true }),
    collection.createIndex(
      { account_email: 1, installation_id: 1, product: 1, operation: 1, idempotency_key: 1 },
      { unique: true },
    ),
    collection.createIndex({ state: 1, updated_at: 1 }),
    collection.createIndex({ state: 1, updated_at: 1, request_id: 1 }),
    collection.createIndex({ account_email: 1, installation_id: 1, created_at: -1 }),
    // Quota recovery reads fast path reservations that may still be live.
    collection.createIndex({ quota_retain_until: 1 }, { partialFilterExpression: { quota_retain_until: { $exists: true } } }),
  ]);
}
