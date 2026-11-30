import { getDb } from './client.js';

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
}) {
  const reservedAt = new Date();
  const quotaExpiresAt = new Date(reservedAt.getTime() + quotaTtlSeconds * 1000);
  const leaseExpiresAt = new Date(reservedAt.getTime() + leaseTtlSeconds * 1000);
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
      reserved_at: reservedAt,
      quota_expires_at: quotaExpiresAt,
      lease_expires_at: leaseExpiresAt,
      retain_until: new Date(Math.max(quotaExpiresAt, leaseExpiresAt)),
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
  const rows = await (await collection())
    .find({ retain_until: { $gt: now } }, { readConcern: { level: 'majority' }, readPreference: 'primary' })
    .limit(MAX_ACTIVE_ENTRIES + 1)
    .toArray();
  if (rows.length > MAX_ACTIVE_ENTRIES) throw new Error('Quota journal is too large to recover safely');
  return rows;
}

export const gatewayQuotaJournal = {
  record: recordQuotaReservation,
  discard: discardQuotaReservation,
  release: releaseQuotaReservation,
  listActive: listActiveQuotaReservations,
};
