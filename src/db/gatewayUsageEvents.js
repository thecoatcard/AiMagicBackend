import { isDeepStrictEqual } from 'node:util';
import { getDb } from './client.js';
import { reportedCoatcardAppVersion } from '../gateway/reportedAppVersion.js';
import { PROVIDER_ATTEMPT_STATES } from './providerAttempts.js';
import { validAccountId, ACCOUNT_DOMAINS } from '../gateway/accountAdmissionContract.js';

const COLLECTION = 'gateway_usage_events';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TERMINAL_STATES = new Set([
  PROVIDER_ATTEMPT_STATES.SUCCEEDED,
  PROVIDER_ATTEMPT_STATES.FAILED,
  PROVIDER_ATTEMPT_STATES.CANCELLED,
  PROVIDER_ATTEMPT_STATES.UNRESOLVED,
]);
const USAGE_COUNTERS = {
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  totalTokens: 'total_tokens',
  cachedInputTokens: 'cached_input_tokens',
  reasoningTokens: 'reasoning_tokens',
  audioInputBytes: 'audio_input_bytes',
  audioOutputBytes: 'audio_output_bytes',
  audioInputDurationMs: 'audio_input_duration_ms',
  audioOutputDurationMs: 'audio_output_duration_ms',
};

export const RELAY_AUDIO_COUNTERS = Object.freeze([
  'audio_input_bytes', 'audio_output_bytes', 'audio_input_duration_ms', 'audio_output_duration_ms',
]);
export const RELAY_AUDIO_USAGE_SOURCE = 'estimated';

// These four counters are relay PCM measurements, never provider billing counters.
// Derive provenance at the response boundary so historical immutable records decode the same way.
export function withRelayAudioSource(usage) {
  if (!usage || !RELAY_AUDIO_COUNTERS.some(field => Number.isSafeInteger(usage[field]) && usage[field] >= 0)) return usage;
  return { ...usage, audio_source: RELAY_AUDIO_USAGE_SOURCE };
}

function requireUuid(value, field) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new TypeError(`${field} must be a UUID`);
  return value.toLowerCase();
}

function requireLabel(value, field) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(value)) {
    throw new TypeError(`${field} must be a normalized label`);
  }
  return value;
}

function requireCount(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${field} must be a non-negative safe integer`);
  return value === 0 ? 0 : value;
}

function normalizeAccount(email) {
  // Internal attempts can explicitly omit account attribution.
  if (email === null) return null;
  if (typeof email !== 'string' || email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new TypeError('accountEmail must be an email address or null');
  }
  return email.toLowerCase();
}

export function normalizeGatewayUsage(usage) {
  if (usage == null) return null;
  if (usage.source !== 'observed' && usage.source !== 'estimated') {
    throw new TypeError('usage.source must be observed or estimated');
  }

  const counters = {};
  for (const [inputField, storedField] of Object.entries(USAGE_COUNTERS)) {
    if (Object.hasOwn(usage, inputField)) counters[storedField] = requireCount(usage[inputField], `usage.${inputField}`);
  }
  if (Object.keys(counters).length === 0) throw new TypeError('usage requires a normalized counter');
  return { source: usage.source, ...counters };
}

// Validate the accounting scope before provider I/O and again when appending.
export function gatewayUsageScope({ accountEmail, product, operation, credentialId, accountId, installationId, domain }) {
  const bound=accountId!==undefined||domain!==undefined;
  if(bound&&(!validAccountId(accountId)||typeof installationId!=='string'||! /^[A-Za-z0-9_-]{1,128}$/.test(installationId)||!ACCOUNT_DOMAINS.includes(domain)))throw new TypeError('Invalid immutable usage receipt scope');
  return {
    ...(bound&&{account_id:accountId,installation_id:installationId,usage_scope_version:1,domain}),
    account_email: normalizeAccount(accountEmail),
    product: requireLabel(product, 'product'),
    operation: requireLabel(operation, 'operation'),
    credential_id: requireUuid(credentialId, 'credentialId'),
  };
}

function toFinalEvent(input) {
  const version = reportedCoatcardAppVersion(input.product, input.reportedAppVersion);
  const attemptId = requireUuid(input.attemptId, 'attemptId');
  if (!TERMINAL_STATES.has(input.status)) throw new TypeError('status must be a terminal attempt state');
  if (!(input.occurredAt instanceof Date) || !Number.isFinite(input.occurredAt.getTime())) {
    throw new TypeError('occurredAt must be a valid Date');
  }

  return {
    _id: `attempt-final:${attemptId}`,
    attempt_id: attemptId,
    request_id: requireUuid(input.requestId, 'requestId'),
    ...gatewayUsageScope(input),
    ...(input.apiKeyId && { api_key_id: input.apiKeyId }),
    ...(version && { reported_app_version: version }),
    status: input.status,
    occurred_at: new Date(input.occurredAt),
    latency_ms: input.latencyMs == null ? null : requireCount(input.latencyMs, 'latencyMs'),
    retries: requireCount(input.retries, 'retries'),
    ...(input.retryPlanned === true && { retry_planned: true }),
    usage: normalizeGatewayUsage(input.usage),
  };
}

/** The document appendGatewayUsageEvent inserts, for callers that write events in bulk. */
export function buildGatewayUsageEvent(input) {
  return toFinalEvent(input);
}

/**
 * Appends one terminal HTTP usage event for an existing provider attempt.
 * The caller must use the same finalization timestamp and counters on retry.
 * Missing usage is null so unknown usage never becomes an observed zero.
 */
export async function appendGatewayUsageEvent(input) {
  const event = toFinalEvent(input);
  const eventId = event._id;
  const collection = (await getDb()).collection(COLLECTION);

  try {
    const result = await collection.insertOne(event, { writeConcern: { w: 'majority' } });
    if (!result.acknowledged) throw new Error('Gateway usage event write was not acknowledged');
    return { status: 'created', eventId };
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }

  // A duplicate can be visible on the primary before it is majority committed.
  const existing = await collection.findOne(
    { _id: eventId },
    { readConcern: { level: 'majority' }, readPreference: 'primary' },
  );
  if (!existing) throw new Error('Duplicate gateway usage event is not majority committed');
  const status = isDeepStrictEqual(event, existing) ? 'replayed' : 'conflict';
  return { status, eventId };
}

/**
 * Aggregates gateway attempt stats per credential ID for admin inventory & usage modal.
 * Returns an empty Map if the collection or aggregate API is unavailable.
 */
export async function getGatewayCredentialUsageMap(credentialIds) {
  const ids = (credentialIds ?? [])
    .filter(id => typeof id === 'string' && UUID.test(id))
    .map(id => id.toLowerCase());
  if (!ids.length) return new Map();
  try {
    const collection = (await getDb()).collection(COLLECTION);
    if (typeof collection?.aggregate !== 'function') return new Map();
    const rows = await collection.aggregate([
      { $match: { credential_id: { $in: ids } } },
      {
        $group: {
          _id: '$credential_id',
          calls: { $sum: 1 },
          success: { $sum: { $cond: [{ $eq: ['$status', PROVIDER_ATTEMPT_STATES.SUCCEEDED] }, 1, 0] } },
          fail: { $sum: { $cond: [{ $eq: ['$status', PROVIDER_ATTEMPT_STATES.FAILED] }, 1, 0] } },
          total_latency: { $sum: { $ifNull: ['$latency_ms', 0] } },
          latency_count: { $sum: { $cond: [{ $ne: ['$latency_ms', null] }, 1, 0] } },
          last_used: { $max: '$occurred_at' },
        },
      },
    ]).toArray();
    const map = new Map();
    for (const row of rows) {
      map.set(row._id, {
        calls: row.calls ?? 0,
        success: row.success ?? 0,
        fail: row.fail ?? 0,
        avg_latency_ms: row.latency_count > 0 ? Math.round(row.total_latency / row.latency_count) : 0,
        last_used: row.last_used instanceof Date ? row.last_used.toISOString() : (row.last_used ?? null),
      });
    }
    return map;
  } catch {
    return new Map();
  }
}

export async function ensureGatewayUsageEventIndexes() {
  const collection = (await getDb()).collection(COLLECTION);
  // MongoDB's built-in unique _id index enforces one final event per attempt.
  await collection.createIndex({ account_email: 1, product: 1, occurred_at: -1, _id: -1 });
  await collection.createIndex({account_id:1,product:1,usage_scope_version:1,occurred_at:-1,_id:-1},{partialFilterExpression:{usage_scope_version:1}});
  // /v1/usage/services matches the date range across all of this account's products.
  await collection.createIndex({ account_email: 1, occurred_at: -1 });
  // The retention index covers all-product date reads; this covers one product.
  await collection.createIndex({ product: 1, occurred_at: -1, _id: -1 });
  await collection.createIndex({ credential_id: 1, occurred_at: -1 });
  await collection.createIndex(
    { api_key_id: 1, occurred_at: -1 },
    { partialFilterExpression: { api_key_id: { $exists: true } } },
  );
}
