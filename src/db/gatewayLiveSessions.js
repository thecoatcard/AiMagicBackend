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
  try {
    const result = await (await getDb()).collection(CHECKPOINTS).insertOne(doc, MAJORITY);
    if (!result.acknowledged) throw new Error('Live checkpoint write was not acknowledged');
    return { status: 'created' };
  } catch (error) {
    if (error?.code !== 11000) throw error;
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
    { projection: { _id: 0, session_id: 1, state: 1, close_reason: 1 } },
  );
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
    db.collection(SESSIONS).createIndex({ state: 1, updated_at: 1 }),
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
