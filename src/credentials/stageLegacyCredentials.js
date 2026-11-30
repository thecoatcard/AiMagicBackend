import { ensureCredentialIndexes } from '../db/credentials.js';
import { createCredentialRecord, credentialFingerprint, decryptCredentialMaterial } from './envelope.js';
import { isValidLegacyCredentialRow, preflightLegacyCredentials } from './legacyMigrationPreflight.js';

const COMPROMISED_REASONS = new Set(['key_leaked', 'key_revoked']);
const MIGRATION_READ_OPTIONS = { readConcern: { level: 'majority' }, readPreference: 'primary' };

const STAT_FIELDS = ['calls', 'success', 'fail'];

const isCount = value => Number.isSafeInteger(value) && value >= 0;

// Copy only valid counters. Anything malformed is dropped, never thrown on.
function copyStats(stats) {
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return undefined;
  const copy = {};
  for (const name of STAT_FIELDS) if (isCount(stats[name])) copy[name] = stats[name];
  return Object.keys(copy).length ? copy : undefined;
}

// Copy only the known probe fields with the expected types.
function copyLastTest(test) {
  if (!test || typeof test !== 'object' || Array.isArray(test)) return undefined;
  const copy = {};
  if (typeof test.ok === 'boolean') copy.ok = test.ok;
  if (typeof test.status === 'string' || Number.isFinite(test.status)) copy.status = test.status;
  if (typeof test.reason === 'string') copy.reason = test.reason;
  if (typeof test.model === 'string') copy.model = test.model;
  if (Number.isFinite(test.latency_ms) && test.latency_ms >= 0) copy.latency_ms = test.latency_ms;
  if (test.at instanceof Date && !Number.isNaN(test.at.getTime())) copy.at = test.at;
  return Object.keys(copy).length ? copy : undefined;
}

function stagedState(row) {
  const state = {
    status: row.status,
    cooldown_until: row.cooldown_until ?? null,
    quarantine_reason: COMPROMISED_REASONS.has(row.last_reason) ? row.last_reason : null,
  };
  const stats = copyStats(row.stats);
  const lastTest = copyLastTest(row.last_test);
  if (stats) state.stats = stats;
  if (lastTest) state.last_test = lastTest;
  return state;
}

// Match rule: only status, cooldown and quarantine decide a conflict. stats and
// last_test are runtime data that the encrypted record owns after staging, so
// they are written once on insert and never compared on a rerun.
async function matchesStagedRecord(existing, state, material, keyProvider) {
  const cooldown = existing.legacy_state?.cooldown_until;
  if (cooldown != null && !(cooldown instanceof Date)) return false;
  if (existing.state !== 'staged' || existing.owner !== 'platform' ||
      existing.kind !== 'provider_api_key' || existing.legacy_state?.status !== state.status ||
      existing.legacy_state.quarantine_reason !== state.quarantine_reason ||
      (cooldown?.getTime() ?? null) !== (state.cooldown_until?.getTime() ?? null)) {
    return false;
  }
  return await decryptCredentialMaterial(existing, keyProvider) === material;
}

/**
 * Copy a bounded, preflighted legacy snapshot into the encrypted repository.
 * Every copy stays staged. The active credential lookup cannot use it.
 */
export async function stageLegacyCredentials(db, { keyProvider, apply = false } = {}) {
  const source = db.collection('api_keys').find({}, {
    ...MIGRATION_READ_OPTIONS,
    projection: { _id: 0, key: 1, status: 1, cooldown_until: 1, last_reason: 1, stats: 1, last_test: 1 },
  });
  const rows = [];
  async function* captureRows() {
    for await (const row of source) {
      if (isValidLegacyCredentialRow(row)) {
        rows.push({ material: row.key, state: stagedState(row) });
      }
      yield row;
    }
  }

  const check = await preflightLegacyCredentials(captureRows());
  const summary = { ...check, pending: 0, staged: 0, reused: 0, conflicts: 0 };
  if (check.status !== 'ready' || rows.length === 0) return summary;

  if (apply) await ensureCredentialIndexes(db);
  const destination = db.collection('credentials');

  for (const { material, state } of rows) {
    const filter = { 'metadata.fingerprint': credentialFingerprint(material) };
    let existing = await destination.findOne(filter, MIGRATION_READ_OPTIONS);
    if (!existing && !apply) {
      summary.pending++;
      continue;
    }
    if (!existing) {
      const record = await createCredentialRecord({ material, keyProvider });
      try {
        const result = await destination.insertOne(
          { ...record, state: 'staged', legacy_state: state, ...(state.quarantine_reason && { quarantined: true }) },
          { writeConcern: { w: 'majority' } },
        );
        if (!result.acknowledged) throw new Error('Credential staging write was not acknowledged');
        summary.staged++;
        continue;
      } catch (error) {
        if (error?.code !== 11000) throw error;
        existing = await destination.findOne(filter, MIGRATION_READ_OPTIONS);
        if (!existing) throw new Error('Conflicting credential staging write');
      }
    }
    if (await matchesStagedRecord(existing, state, material, keyProvider)) {
      summary.reused++;
    } else {
      summary.status = 'blocked';
      summary.conflicts++;
    }
  }
  return summary;
}
