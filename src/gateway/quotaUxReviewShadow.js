import { GATEWAY_CAPABILITY_PROFILES } from './capabilityPolicy.js';
import { mergeLiveProfiles } from './liveProfiles.js';

const profiles = mergeLiveProfiles(GATEWAY_CAPABILITY_PROFILES);
const SCOPES = new Set(['typed_shared_hourly', 'typed_product', 'legacy_rate_limit']);
const LIMIT = 1e9;

function counts(row, mode) {
  if (!row || typeof row !== 'object' || Object.keys(row).some(key =>
    !['mode', 'durationMs', 'attempts', 'quotaDenials', 'used', 'limit'].includes(key)) ||
    row.mode !== mode || ![row.attempts, row.quotaDenials, row.used, row.limit, row.durationMs].every(n =>
      Number.isSafeInteger(n) && n >= 0 && n <= LIMIT) || row.attempts < row.quotaDenials || row.used > row.limit ||
    row.limit < 1 || row.durationMs < 60_000 || row.durationMs > 3_600_000) return null;
  return row;
}

export function quotaUxReviewSnapshot(input, { now = Date.now } = {}) {
  if (!input || typeof input !== 'object' || Object.keys(input).some(k =>
    !['observedAt', 'mode', 'product', 'operation', 'baseline', 'current'].includes(k)) ||
    typeof input.product !== 'string' || !Object.hasOwn(profiles, input.product) ||
    typeof input.operation !== 'string' || !Object.hasOwn(profiles[input.product], input.operation) ||
    !SCOPES.has(input.mode) || !Number.isSafeInteger(input.observedAt) || input.observedAt > now()) return null;
  const prior = counts(input.baseline, input.mode), current = counts(input.current, input.mode);
  if (!prior || !current || prior.durationMs !== current.durationMs) return null;
  const samples = Math.min(prior.attempts, current.attempts);
  if (samples < 30) return { id: 34, observedAt: input.observedAt, samples: 0, stats: {} };
  return { id: 34, observedAt: input.observedAt, samples, stats: {
    denialRate: current.quotaDenials / current.attempts, baselineDenialRate: prior.quotaDenials / prior.attempts,
    overallUtilization: current.used / current.limit,
  } };
}
