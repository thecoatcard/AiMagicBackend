import { getDb } from './client.js';
import { PROVIDER_ATTEMPT_STATES } from './providerAttempts.js';

const READ_OPTIONS = { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 3000 };
const MAX_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const EVENT_PREFIX = 'attempt-final:';
const LABEL = /^[a-z][a-z0-9_-]{0,63}$/;
const STATES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNRESOLVED']);
const COUNTERS = [
  'input_tokens', 'output_tokens', 'total_tokens', 'cached_input_tokens', 'reasoning_tokens',
  'audio_input_bytes', 'audio_output_bytes', 'audio_input_duration_ms', 'audio_output_duration_ms',
];
const EVENT_PROJECTION = Object.fromEntries([
  '_id', 'request_id', 'operation', 'status', 'occurred_at', 'latency_ms', 'retries',
  'usage.source', ...COUNTERS.map(field => `usage.${field}`),
].map(field => [field, 1]));

export class InvalidGatewayUsageQuery extends Error {}

function scopedFilter({ accountEmail, product }) {
  if (typeof accountEmail !== 'string' || accountEmail.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(accountEmail) ||
      typeof product !== 'string' || !LABEL.test(product)) {
    throw new TypeError('Invalid authenticated gateway usage scope');
  }
  return { account_email: accountEmail.toLowerCase(), product };
}

function readDate(value) {
  if (typeof value !== 'string' || !ISO_UTC.test(value)) return null;
  const date = new Date(value);
  const normalized = value.includes('.') ? value : value.replace('Z', '.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString() === normalized ? date : null;
}

function isEventId(value) {
  return typeof value === 'string' && value.startsWith(EVENT_PREFIX) && UUID.test(value.slice(EVENT_PREFIX.length));
}

function decodeCursor(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length > 160 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new InvalidGatewayUsageQuery('Invalid usage cursor');
  }
  const bytes = Buffer.from(value, 'base64url');
  const parts = bytes.toString('utf8').split('|');
  const time = readDate(parts[0]);
  if (bytes.toString('base64url') !== value || parts.length !== 2 || !time || !isEventId(parts[1])) {
    throw new InvalidGatewayUsageQuery('Invalid usage cursor');
  }
  return { time, id: parts[1] };
}

function encodeCursor(event) {
  return Buffer.from(`${event.occurred_at.toISOString()}|${event._id}`, 'utf8').toString('base64url');
}

function publicUsage(usage) {
  if (usage?.source !== 'observed' && usage?.source !== 'estimated') return null;
  const counters = Object.fromEntries(COUNTERS.filter(field =>
    Object.hasOwn(usage, field) && Number.isSafeInteger(usage[field]) && usage[field] >= 0)
    .map(field => [field, usage[field]]));
  return Object.keys(counters).length > 0 ? { source: usage.source, ...counters } : null;
}

function publicEvent(doc) {
  if (!isEventId(doc._id) || typeof doc.request_id !== 'string' || !UUID.test(doc.request_id) ||
      typeof doc.operation !== 'string' || !LABEL.test(doc.operation) || !STATES.has(doc.status) ||
      !(doc.occurred_at instanceof Date)) {
    throw new Error('Invalid stored usage event');
  }
  return {
    event_id: doc._id,
    request_id: doc.request_id,
    operation: doc.operation,
    status: doc.status,
    occurred_at: doc.occurred_at.toISOString(),
    latency_ms: doc.latency_ms == null ? null : safeCount(doc.latency_ms),
    retries: safeCount(doc.retries),
    usage: publicUsage(doc.usage),
  };
}

/** Reads one bounded page in descending (occurred_at, _id) order. */
export async function listGatewayUsageEvents(scope, { limit = '25', cursor } = {}) {
  const filter = scopedFilter(scope);
  if (typeof limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(limit)) {
    throw new InvalidGatewayUsageQuery('Usage limit must be between 1 and 100');
  }
  const size = Number(limit);
  const after = decodeCursor(cursor);
  if (after) {
    filter.$or = [
      { occurred_at: { $lt: after.time } },
      { occurred_at: after.time, _id: { $lt: after.id } },
    ];
  }
  const collection = (await getDb()).collection('gateway_usage_events');
  const records = await collection.find(filter, { ...READ_OPTIONS, projection: EVENT_PROJECTION })
    .sort({ occurred_at: -1, _id: -1 })
    .limit(size + 1)
    .toArray();
  const page = records.slice(0, size);
  return {
    events: page.map(publicEvent),
    next_cursor: records.length > size ? encodeCursor(page.at(-1)) : null,
  };
}

function usageGrouping() {
  const fields = {};
  for (const counter of COUNTERS) {
    const value = `$usage.${counter}`;
    const present = { $isNumber: value };
    fields[counter] = { $sum: { $cond: [present, value, 0] } };
    fields[`${counter}_count`] = { $sum: { $cond: [present, 1, 0] } };
  }
  return {
    _id: { $cond: [{ $in: ['$usage.source', ['observed', 'estimated']] }, '$usage.source', 'missing'] },
    event_count: { $sum: 1 },
    ...fields,
  };
}

function safeCount(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Usage total is outside the response range');
  return value;
}

/** Summarizes a half-open [from, to) window without merging usage sources. */
export async function summarizeGatewayUsage(scope, { from, to } = {}) {
  const filter = scopedFilter(scope);
  const start = readDate(from);
  const end = readDate(to);
  if (!start || !end || end <= start || end - start > MAX_WINDOW_MS) {
    throw new InvalidGatewayUsageQuery('A UTC ISO usage window of at most 31 days is required');
  }

  const collection = (await getDb()).collection('gateway_usage_events');
  const groups = await collection.aggregate([
    { $match: { ...filter, occurred_at: { $gte: start, $lt: end } } },
    { $group: usageGrouping() },
  ], READ_OPTIONS).toArray();
  const summary = {
    from: start.toISOString(), to: end.toISOString(),
    observed: { event_count: 0, counters: {} },
    estimated: { event_count: 0, counters: {} },
    missing: { event_count: 0 },
  };
  for (const group of groups) {
    if (!['observed', 'estimated', 'missing'].includes(group._id)) continue;
    const bucket = summary[group._id];
    bucket.event_count = safeCount(group.event_count);
    if (group._id === 'missing') continue;
    for (const counter of COUNTERS) {
      if (group[`${counter}_count`] > 0) bucket.counters[counter] = safeCount(group[counter]);
    }
  }
  return summary;
}

function sumObserved(counter) {
  return { $sum: { $cond: [{ $eq: ['$usage.source', 'observed'] }, `$usage.${counter}`, 0] } };
}

/** Aggregates attributed API requests within a half-open UTC window. */
export async function summarizeDeveloperUsage(accountEmail, { start, end, keyId }) {
  const scope = scopedFilter({ accountEmail, product: 'api' });
  const collection = (await getDb()).collection('gateway_usage_events');
  const rows = await collection.aggregate([
    {
      $match: {
        ...scope,
        api_key_id: keyId ?? { $exists: true },
        occurred_at: { $gte: start, $lt: end },
      },
    },
    {
      $group: {
        _id: {
          date: { $dateToString: { date: '$occurred_at', format: '%Y-%m-%d', timezone: 'UTC' } },
          key_id: '$api_key_id',
          request_id: '$request_id',
        },
        // A successful attempt is terminal. Earlier failed attempts can still have observed usage.
        succeeded: { $max: { $cond: [{ $eq: ['$status', PROVIDER_ATTEMPT_STATES.SUCCEEDED] }, 1, 0] } },
        prompt_tokens: sumObserved('input_tokens'),
        completion_tokens: sumObserved('output_tokens'),
      },
    },
    {
      $group: {
        _id: { date: '$_id.date', key_id: '$_id.key_id' },
        requests: { $sum: 1 },
        prompt_tokens: { $sum: '$prompt_tokens' },
        completion_tokens: { $sum: '$completion_tokens' },
        errors: { $sum: { $subtract: [1, '$succeeded'] } },
      },
    },
    { $sort: { '_id.date': 1, '_id.key_id': 1 } },
  ], READ_OPTIONS).toArray();

  return rows.map(row => ({
    date: row._id.date,
    key_id: row._id.key_id,
    requests: safeCount(row.requests),
    prompt_tokens: safeCount(row.prompt_tokens),
    completion_tokens: safeCount(row.completion_tokens),
    errors: safeCount(row.errors),
  }));
}
