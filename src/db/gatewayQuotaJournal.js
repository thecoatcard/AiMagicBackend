import { getDb } from './client.js';
import { SHARED_HOUR_MS } from '../gateway/sharedAccountQuota.js';

const COLLECTION = 'gateway_quota_journal';
const MAJORITY_WRITE = { writeConcern: { w: 'majority' } };
const MAX_ACTIVE_ENTRIES = 100_000;

let indexes;

function ensureIndexes(collection) {
  // Entries disappear once neither the quota window nor the lease can matter.
  indexes ??= collection.createIndex({ retain_until: 1 }, { expireAfterSeconds: 0 }).catch(error => {
    indexes = undefined;
    throw error;
  });
  return indexes;
}

async function collection() {
  return (await getDb()).collection(COLLECTION);
}

/**
 * Durable intent for one Redis quota reservation. It is written before Redis is
 * touched, so a lost Redis instance can be rebuilt without ever under-counting.
 * Replays of the same reservation keep the first entry's timing. Each caller
 * stamps its own `attempt`, and only that attempt may discard the entry, so a
 * denied attempt cannot delete the entry of a concurrent admitted one.
 */
export async function recordQuotaReservation({
  id, accountEmail, installationId, product, reservationId, units, quotaTtlSeconds, leaseTtlSeconds,
  attempt, leaseToken,
  sharedAccountQuota, sharedQuotaBucket,
}) {
  const reservedAt = new Date();
  const quotaExpiresAt = new Date(reservedAt.getTime() + quotaTtlSeconds * 1000);
  const leaseExpiresAt = new Date(reservedAt.getTime() + leaseTtlSeconds * 1000);
  const sharedExpiresAt = sharedQuotaBucket === undefined ? 0 : (sharedQuotaBucket + 1) * SHARED_HOUR_MS;
  const entries = await collection();
  await ensureIndexes(entries);
  const result = await entries.updateOne({ _id: id }, {
    $set: { attempt, ...(leaseToken && { lease_token: leaseToken }) },
    $setOnInsert: {
      account_email: accountEmail,
      installation_id: installationId,
      product,
      reservation_id: reservationId,
      units,
      ...(sharedAccountQuota && { shared_account_quota: true }),
      ...(sharedQuotaBucket !== undefined && { shared_account_bucket: sharedQuotaBucket }),
      reserved_at: reservedAt,
      quota_expires_at: quotaExpiresAt,
      lease_expires_at: leaseExpiresAt,
      retain_until: new Date(Math.max(quotaExpiresAt, leaseExpiresAt, sharedExpiresAt)),
    },
  }, { upsert: true, ...MAJORITY_WRITE });
  if (result?.acknowledged !== true) throw new Error('Quota journal write was not acknowledged');
}

export async function discardQuotaReservation(id, attempt) {
  await (await collection()).deleteOne({ _id: id, attempt }, MAJORITY_WRITE);
}

export async function releaseQuotaReservation(id) {
  await (await collection()).updateOne({ _id: id }, { $set: { released_at: new Date() } }, MAJORITY_WRITE);
}

/** Entries whose quota window or lease may still be live. Fails closed above the cap. */
export async function listActiveQuotaReservations(now = new Date()) {
  const database = await getDb();
  const readOptions = { readConcern: { level: 'majority' }, readPreference: 'primary' };
  const rows = await database.collection(COLLECTION)
    .find({ retain_until: { $gt: now } }, readOptions)
    .limit(MAX_ACTIVE_ENTRIES + 1)
    .toArray();
  if (rows.length > MAX_ACTIVE_ENTRIES) throw new Error('Quota journal is too large to recover safely');
  // Fast path requests carry their reservation on gateway_requests instead of the journal.
  const fast = await database.collection('gateway_requests')
    .find({ quota_retain_until: { $gt: now } }, readOptions)
    .limit(MAX_ACTIVE_ENTRIES + 1 - rows.length)
    .toArray();
  if (rows.length + fast.length > MAX_ACTIVE_ENTRIES) throw new Error('Quota journal is too large to recover safely');
  const journaled = new Set(rows.map(row => row.reservation_id));
  return [...rows, ...fast.filter(doc => !journaled.has(doc.request_id)).map(doc => ({
    account_email: doc.account_email,
    installation_id: doc.installation_id,
    product: doc.product,
    reservation_id: doc.request_id,
    units: doc.quota_units,
    ...(doc.quota_shared_account && { shared_account_quota: true }),
    ...(doc.quota_shared_account_bucket !== undefined && { shared_account_bucket: doc.quota_shared_account_bucket }),
    reserved_at: doc.quota_reserved_at,
    quota_expires_at: doc.quota_expires_at,
    lease_expires_at: doc.quota_lease_expires_at,
    retain_until: doc.quota_retain_until,
    lease_token: doc.quota_lease_token,
    released_at: doc.quota_released_at,
  }))];
}

export const gatewayQuotaJournal = {
  record: recordQuotaReservation,
  discard: discardQuotaReservation,
  release: releaseQuotaReservation,
  listActive: listActiveQuotaReservations,
};
