import { isDeepStrictEqual } from 'node:util';
import { getDb } from './client.js';
import { normalizeGatewayUsage } from './gatewayUsageEvents.js';
import { reportedCoatcardAppVersion } from '../gateway/reportedAppVersion.js';

const SESSIONS = 'gateway_live_sessions';
const CHECKPOINTS = 'gateway_live_checkpoints';
const MAJORITY = { writeConcern: { w: 'majority' } };

// Checkpoints live in their own collection. gateway_usage_events holds exactly
// one final event per attempt, and the usage reads reject any other event id.

/** Durable session record. session_id equals the admission request_id. */
export async function createLiveSessionRecord({ sessionId, attemptId, accountEmail, installationId, product, operation, model, reportedAppVersion }) {
  const version = reportedCoatcardAppVersion(product, reportedAppVersion);
  const doc = {
    _id: sessionId,
    session_id: sessionId,
    attempt_id: attemptId,
    account_email: accountEmail.toLowerCase(),
    installation_id: installationId,
    product,
    operation,
    model,
    ...(version && { reported_app_version: version }),
    state: 'OPEN',
    created_at: new Date(),
    updated_at: new Date(),
  };
  const result = await (await getDb()).collection(SESSIONS).insertOne(doc, MAJORITY);
  if (!result.acknowledged) throw new Error('Live session write was not acknowledged');
  return doc;
}

/** Appends one cumulative usage checkpoint. A replay of the same sequence is a no-op. */
export async function appendLiveCheckpoint({ sessionId, attemptId, sequence, usage, occurredAt }) {
  const doc = {
    _id: `live-checkpoint:${attemptId}:${sequence}`,
    session_id: sessionId,
    attempt_id: attemptId,
    sequence,
    occurred_at: occurredAt,
    usage: normalizeGatewayUsage(usage),
  };
  const collection = (await getDb()).collection(CHECKPOINTS);
  try {
    const result = await collection.insertOne(doc, MAJORITY);
    if (!result.acknowledged) throw new Error('Live checkpoint write was not acknowledged');
    return { status: 'created' };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const stored = await collection.findOne({ _id: doc._id }, {
      readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 3_000,
      projection: { _id: 1, session_id: 1, attempt_id: 1, sequence: 1, occurred_at: 1, usage: 1 },
    });
    if (!stored) throw new Error('Live checkpoint replay was not confirmed');
    if (!isDeepStrictEqual(stored, doc)) {
      throw Object.assign(new Error('Live checkpoint replay disagrees with stored content'), { code: 'LIVE_CHECKPOINT_CONFLICT' });
    }
    return { status: 'replayed' };
  }
}

/** Returns a durable live session record scoped to the authenticated installation, or null. */
export async function getLiveSessionRecord({ sessionId, accountEmail, installationId, product }) {
  return (await getDb()).collection(SESSIONS).findOne(
    {
      _id: sessionId,
      account_email: accountEmail.toLowerCase(),
      installation_id: installationId,
      product,
    },
    { projection: { _id: 0, session_id: 1, state: 1, close_reason: 1, cancel_requested_at: 1 },
      readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 2000 },
  );
}

/** Store one cancellation request for the original account, installation and product. */
export async function requestLiveCancellation({ sessionId, accountEmail, installationId, product }) {
  return (await getDb()).collection(SESSIONS).findOneAndUpdate({
    _id: sessionId, account_email: accountEmail.toLowerCase(), installation_id: installationId, product, state: 'OPEN',
  }, [{ $set: { cancel_requested_at: { $ifNull: ['$cancel_requested_at', '$$NOW'] } } }], {
    ...MAJORITY, returnDocument: 'after', projection: { _id: 0, session_id: 1, state: 1, cancel_requested_at: 1 }, timeoutMS: 2000,
  });
}

/** The relay supplies only the IDs it currently owns. */
export async function findRequestedLiveCancellations(ids) {
  if (!ids.length) return [];
  if (ids.length > 100) throw new TypeError('Cancellation lookup must be bounded');
  const rows = await (await getDb()).collection(SESSIONS).find({
    _id: { $in: ids }, state: 'OPEN', cancel_requested_at: { $type: 'date' },
  }, { projection: { _id: 1 }, readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 2000 }).toArray();
  return rows.map(row => row._id);
}

/** Marks the session terminal once, with the close reason for operators. */
export async function finishLiveSessionRecord({ sessionId, status, reason }) {
  const result = await (await getDb()).collection(SESSIONS).updateOne(
    { _id: sessionId, state: 'OPEN' },
    { $set: { state: status, close_reason: reason, finished_at: new Date(), updated_at: new Date() } },
    MAJORITY,
  );
  return { status: result.modifiedCount === 1 ? 'finished' : 'not_found_or_already_finished' };
}

let indexedDb = null;
let indexPromise = null;

export async function ensureLiveSessionIndexes() {
  const db = await getDb();
  if (indexedDb === db && indexPromise) return indexPromise;
  indexedDb = db;
  indexPromise = Promise.all([
    db.collection(SESSIONS).createIndex({ account_email: 1, installation_id: 1, created_at: -1 }),
    db.collection(SESSIONS).createIndex({ state: 1, updated_at: 1, _id: 1 }),
    db.collection(CHECKPOINTS).createIndex({ session_id: 1, sequence: 1 }),
  ]).catch(error => {
    if (indexedDb === db) {
      indexedDb = null;
      indexPromise = null;
    }
    throw error;
  });
  return indexPromise;
}
