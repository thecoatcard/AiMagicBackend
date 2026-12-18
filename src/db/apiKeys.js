import { config } from '../config.js';
import { getDb } from './client.js';
import { LEGACY_POOL_FILTER } from './credentials.js';

const COLLECTION = 'api_keys';
const CREDENTIALS = 'credentials';

// In encrypted mode the "key" argument is an opaque credential ID and the
// state lives under legacy_state on the encrypted record. No raw key is stored.
const encrypted = () => config.legacyCredentialMode === 'encrypted';
const COMPROMISED_REASONS = new Set(['key_leaked', 'key_revoked']);
const byId = key => ({ credential_id: key, ...LEGACY_POOL_FILTER });

function toLegacyRow(record) {
  const state = record.legacy_state ?? {};
  return {
    key: record.credential_id,
    status: state.status,
    cooldown_until: state.cooldown_until ?? null,
    last_reason: state.last_reason ?? state.quarantine_reason ?? null,
    last_test: state.last_test,
    stats: state.stats,
  };
}

function cooldownGuard(statusField, cooldownField, until) {
  return {
    [statusField]: { $nin: ['disabled', 'removed'] },
    $or: [
      { [cooldownField]: null },
      { [cooldownField]: { $lt: until } },
    ],
  };
}

/**
 * Persist an API key with its state.
 */
export async function upsertApiKey(key, { status = 'active', cooldownUntil = null, reason = null } = {}) {
  const db = await getDb();
  if (encrypted()) {
    const update = { 'legacy_state.status': status, 'legacy_state.cooldown_until': cooldownUntil, updated_at: new Date() };
    if (reason) update['legacy_state.last_reason'] = reason;
    // Top-level flag the gateway lease filters read. It is never cleared here.
    if (COMPROMISED_REASONS.has(reason)) update.quarantined = true;
    const filter = status === 'cooldown' ? { ...byId(key), quarantined: { $ne: true },
      ...cooldownGuard('legacy_state.status', 'legacy_state.cooldown_until', cooldownUntil) } : byId(key);
    await db.collection(CREDENTIALS).updateOne(filter, { $set: update }, { writeConcern: { w: 'majority' } });
    return;
  }
  const update = {
    status,
    cooldown_until: cooldownUntil,
    updated_at: new Date()
  };
  if (reason) update.last_reason = reason;
  await db.collection(COLLECTION).updateOne(
    status === 'cooldown' ? { key, ...cooldownGuard('status', 'cooldown_until', cooldownUntil) } : { key },
    { $set: update },
    { upsert: status !== 'cooldown' }
  );
}

/**
 * Remove an API key from the database. Encrypted records are only retired from
 * the legacy pool so the ciphertext stays available for audit and rollback.
 */
export async function removeApiKey(key) {
  const db = await getDb();
  if (encrypted()) {
    await db.collection(CREDENTIALS).updateOne(
      byId(key),
      // Retire from the legacy pool only. The top-level state is left alone so
      // a removal here does not disable the credential for the gateway.
      { $set: { 'legacy_state.status': 'removed', legacy_removed_at: new Date(), updated_at: new Date() } },
      { writeConcern: { w: 'majority' } },
    );
    return;
  }
  await db.collection(COLLECTION).deleteOne({ key });
}

export async function getApiKey(key) {
  const db = await getDb();
  if (encrypted()) {
    const record = await db.collection(CREDENTIALS).findOne(byId(key), { projection: { credential_id: 1, legacy_state: 1 } });
    return record && toLegacyRow(record);
  }
  return db.collection(COLLECTION).findOne({ key });
}

export async function recordKeyTest(key, { ok, status, reason, model, latencyMs }) {
  const db = await getDb();
  const last_test = { ok, status, reason, model, latency_ms: latencyMs, at: new Date() };
  if (encrypted()) {
    await db.collection(CREDENTIALS).updateOne(byId(key), { $set: { 'legacy_state.last_test': last_test } });
    return;
  }
  await db.collection(COLLECTION).updateOne({ key }, { $set: { last_test } });
}

/**
 * Atomically add to a key's call counters (`inc` uses `calls`, `success`, `fail`).
 */
export async function incrementApiKeyStats(key, inc) {
  const db = await getDb();
  const at = new Date();
  if (encrypted()) {
    const fields = Object.fromEntries(Object.entries(inc).map(([name, n]) => [`legacy_state.stats.${name}`, n]));
    await db.collection(CREDENTIALS).updateOne(byId(key), { $inc: fields, $set: { 'legacy_state.stats_updated_at': at } });
    return;
  }
  const fields = Object.fromEntries(Object.entries(inc).map(([name, n]) => [`stats.${name}`, n]));
  await db.collection(COLLECTION).updateOne({ key }, { $inc: fields, $set: { stats_updated_at: at } });
}

/**
 * Retrieve all API keys from the database.
 */
export async function getAllApiKeys() {
  const db = await getDb();
  if (encrypted()) {
    const records = await db.collection(CREDENTIALS)
      .find(LEGACY_POOL_FILTER, { projection: { credential_id: 1, legacy_state: 1 } }).toArray();
    return records.map(toLegacyRow);
  }
  return db.collection(COLLECTION).find({}).toArray();
}
