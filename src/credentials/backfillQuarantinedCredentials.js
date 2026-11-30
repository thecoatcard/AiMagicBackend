const COMPROMISED_REASONS = ['key_leaked', 'key_revoked'];
const READ_OPTIONS = { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 10_000 };
const DEFAULT_LIMIT = 1000;
const MAX_LIMIT = 10_000;

// Only records that say they were compromised and lack the flag.
const NEEDS_FLAG = {
  quarantined: { $ne: true },
  $or: [
    { 'legacy_state.quarantine_reason': { $in: COMPROMISED_REASONS } },
    { 'legacy_state.last_reason': { $in: COMPROMISED_REASONS } },
  ],
};

/**
 * Set the top-level `quarantined` flag on credentials staged before the flag
 * existed. Safe to rerun. Each run touches at most `limit` records and never
 * reads the encrypted material. The report holds counts only.
 */
export async function backfillQuarantinedCredentials(db, { apply = false, limit = DEFAULT_LIMIT } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new TypeError(`limit must be an integer from 1 to ${MAX_LIMIT}`);
  }
  const credentials = db.collection('credentials');
  const rows = await credentials
    .find(NEEDS_FLAG, { ...READ_OPTIONS, projection: { _id: 1 } })
    .sort({ _id: 1 })
    .limit(limit + 1)
    .toArray();
  const matched = Math.min(rows.length, limit);
  const more = rows.length > limit;
  const ids = rows.slice(0, matched).map(row => row._id);
  const summary = { status: 'ready', matched, updated: 0, more };
  if (!apply || matched === 0) return summary;

  const result = await credentials.updateMany(
    { _id: { $in: ids }, ...NEEDS_FLAG },
    { $set: { quarantined: true } },
    { writeConcern: { w: 'majority' } },
  );
  if (!result.acknowledged) throw new Error('Quarantine backfill write was not acknowledged');
  summary.updated = result.modifiedCount;
  return summary;
}
