import { createHash } from 'node:crypto';

const LEGACY_STATES = new Set(['active', 'cooldown', 'disabled']);
const COMPROMISED_REASONS = new Set(['key_leaked', 'key_revoked']);
const MAX_RECORDS = 100_000;

function hasValidKey(key) {
  // The legacy selector cannot distinguish keys shorter than nine characters.
  // Header values must have no whitespace or control characters.
  return typeof key === 'string' && key.length >= 9 && key.length <= 512 &&
    /^[\x21-\x7e]+$/.test(key);
}

function hasValidState({ status, cooldown_until: cooldownUntil, last_reason: reason }) {
  if (!LEGACY_STATES.has(status) || (reason != null && typeof reason !== 'string')) return false;
  if (status !== 'disabled' && COMPROMISED_REASONS.has(reason)) return false;
  if (status !== 'cooldown') return cooldownUntil == null;
  return cooldownUntil instanceof Date && Number.isFinite(cooldownUntil.getTime());
}

export function isValidLegacyCredentialRow(row) {
  return hasValidKey(row?.key) && hasValidState(row);
}

/**
 * Checks a read-only legacy Mongo cursor without writing or calling a provider.
 * Count duplicate material after its first occurrence, even for invalid rows.
 * No row in a duplicate group counts as ready.
 */
export async function preflightLegacyCredentials(records, { maxRecords = 10_000 } = {}) {
  if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_RECORDS) {
    throw new RangeError('Credential preflight limit must be an integer from 1 to 100000');
  }

  const report = { status: 'ready', scanned: 0, ready: 0, invalid: 0, duplicates: 0, limitExceeded: false };
  const seen = new Map();

  try {
    for await (const record of records) {
      if (report.scanned === maxRecords) {
        report.limitExceeded = true;
        break;
      }
      report.scanned++;

      const key = record?.key;
      if (!hasValidKey(key)) {
        report.invalid++;
        continue;
      }

      const valid = hasValidState(record);
      if (!valid) report.invalid++;

      const digest = createHash('sha256').update(key).digest('hex');
      if (seen.has(digest)) {
        report.duplicates++;
        if (seen.get(digest)) report.ready--;
        seen.set(digest, false);
      } else {
        seen.set(digest, valid);
        if (valid) report.ready++;
      }
    }
  } catch {
    // Cursor errors can contain connection details or document values.
    const error = new Error('Could not read legacy credential records');
    error.code = 'CREDENTIAL_PREFLIGHT_READ_FAILED';
    throw error;
  }

  if (report.invalid || report.duplicates || report.limitExceeded) report.status = 'blocked';
  return report;
}
