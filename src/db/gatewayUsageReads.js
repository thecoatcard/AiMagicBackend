import { getDb } from './client.js';
import { RELAY_AUDIO_COUNTERS, RELAY_AUDIO_USAGE_SOURCE, withRelayAudioSource } from './gatewayUsageEvents.js';
import { groupGatewayRequests, gatewayRequestTotals } from './gatewayUsageAggregation.js';
import { PROVIDER_ATTEMPT_STATES } from './providerAttempts.js';

const READ_OPTIONS = { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 3000 };
const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const EVENT_PREFIX = 'attempt-final:';
const LABEL = /^[a-z][a-z0-9_-]{0,63}$/;
const STATES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNRESOLVED']);
const COUNTERS = [
  'input_tokens', 'output_tokens', 'total_tokens', 'cached_input_tokens', 'reasoning_tokens',
  ...RELAY_AUDIO_COUNTERS,
];
const EVENT_PROJECTION = Object.fromEntries([
  '_id', 'request_id', 'operation', 'status', 'occurred_at', 'latency_ms', 'retries',
  'usage.source', ...COUNTERS.map(field => `usage.${field}`),
].map(field => [field, 1]));

export class InvalidGatewayUsageQuery extends Error {}

function legacyDeveloperFilter({ accountEmail, product }) {
  if (typeof accountEmail !== 'string' || accountEmail.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(accountEmail) ||
      typeof product !== 'string' || !LABEL.test(product)) {
    throw new TypeError('Invalid authenticated gateway usage scope');
  }
  return { account_email: accountEmail.toLowerCase(), product };
}

function scopedFilter({accountId,product}) {
  if(typeof accountId!=='string'||! /^[a-f0-9]{24}$/.test(accountId)||typeof product!=='string'||!LABEL.test(product))throw new TypeError('Immutable authenticated usage scope required');
  return {account_id:accountId,product,usage_scope_version:1};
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
  return Object.keys(counters).length > 0 ? withRelayAudioSource({ source: usage.source, ...counters }) : null;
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
    coverage: 'bound-receipts-only',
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
    audio_event_count: { $sum: { $cond: [
      { $or: RELAY_AUDIO_COUNTERS.map(counter => ({ $isNumber: '$usage.' + counter })) }, 1, 0,
    ] } },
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
  // Dictation requests a device-calendar month. A fall-back transition can make it longer than 31 elapsed days.
  const maxDays = filter.product === 'dictation' ? 32 : 31;
  if (!start || !end || end <= start || end - start > maxDays * DAY_MS) {
    throw new InvalidGatewayUsageQuery('A UTC ISO usage window of at most ' + maxDays + ' days is required');
  }

  const collection = (await getDb()).collection('gateway_usage_events');
  const [result] = await collection.aggregate([
    { $match: { ...filter, occurred_at: { $gte: start, $lt: end } } },
    { $facet: {
      usage: [{ $group: usageGrouping() }],
      logical: [...groupGatewayRequests(), { $group: { _id: null, ...gatewayRequestTotals() } }],
    } },
  ], READ_OPTIONS).toArray();
  const summary = {
    from: start.toISOString(), to: end.toISOString(),
    coverage:'bound-receipts-only',
    observed: { event_count: 0, counters: {} },
    estimated: { event_count: 0, counters: {} },
    missing: { event_count: 0 },
    request_count: 0, attempt_count: 0, request_outcomes: { succeeded: 0, failed: 0, cancelled: 0, unresolved: 0 },
  };
  const logical = result?.logical?.[0];
  if (logical) {
    summary.request_count = safeCount(logical.requests);
    summary.attempt_count = safeCount(logical.attempts);
    for (const field of Object.keys(summary.request_outcomes)) summary.request_outcomes[field] = safeCount(logical[field]);
  }
  for (const group of result?.usage ?? []) {
    if (!['observed', 'estimated', 'missing'].includes(group._id)) continue;
    const bucket = summary[group._id];
    bucket.event_count = safeCount(group.event_count);
    if (group._id === 'missing') continue;
    const audio = summary[RELAY_AUDIO_USAGE_SOURCE];
    if (group.audio_event_count > 0) {
      audio.audio_event_count = safeCount((audio.audio_event_count ?? 0) + safeCount(group.audio_event_count));
    }
    for (const counter of COUNTERS) {
      if (!(group[counter + '_count'] > 0)) continue;
      const count = safeCount(group[counter]);
      if (RELAY_AUDIO_COUNTERS.includes(counter)) {
        audio.counters[counter] = safeCount((audio.counters[counter] ?? 0) + count);
      } else {
        bucket.counters[counter] = count;
      }
    }
  }
  return summary;
}

function sumObserved(counter) {
  return { $sum: { $cond: [{ $eq: ['$usage.source', 'observed'] }, `$usage.${counter}`, 0] } };
}

/** Aggregates attributed API requests within a half-open UTC window. */
export async function summarizeDeveloperUsage(accountEmail, { start, end, keyId }) {
  const scope = legacyDeveloperFilter({ accountEmail, product: 'api' });
  const collection = (await getDb()).collection('gateway_usage_events');
  const utcDay = date => ({ $dateToString: { date, format: '%Y-%m-%d', timezone: 'UTC' } });
  const [result] = await collection.aggregate([
    {
      $match: {
        ...scope,
        api_key_id: keyId ?? { $exists: true },
        occurred_at: { $gte: start, $lt: end },
      },
    },
    { $facet: {
      // Provider costs belong to the day of each attempt, including provisionally failed retries.
      tokens: [{ $group: {
        _id: { date: utcDay('$occurred_at'), key_id: '$api_key_id' },
        prompt_tokens: sumObserved('input_tokens'),
        completion_tokens: sumObserved('output_tokens'),
      } }],
      completed: [
        // Older events may not have retry_planned; keep compatibility and deduplicate across the window.
        { $match: { retry_planned: { $ne: true } } },
        { $group: {
          _id: { key_id: '$api_key_id', request_id: '$request_id' },
          completed_at: { $max: '$occurred_at' },
          succeeded: { $max: { $cond: [{ $eq: ['$status', PROVIDER_ATTEMPT_STATES.SUCCEEDED] }, 1, 0] } },
        } },
        { $group: {
          _id: { date: utcDay('$completed_at'), key_id: '$_id.key_id' },
          requests: { $sum: 1 },
          errors: { $sum: { $subtract: [1, '$succeeded'] } },
        } },
      ],
    } },
  ], READ_OPTIONS).toArray();

  const days = new Map();
  function day(row) {
    const { date, key_id } = row._id;
    const key = JSON.stringify([date, key_id]);
    if (!days.has(key)) days.set(key, { date, key_id, requests: 0, prompt_tokens: 0, completion_tokens: 0, errors: 0 });
    return days.get(key);
  }
  for (const row of result?.tokens ?? []) {
    const promptTokens = safeCount(row.prompt_tokens);
    const completionTokens = safeCount(row.completion_tokens);
    if (promptTokens || completionTokens) Object.assign(day(row), {
      prompt_tokens: promptTokens, completion_tokens: completionTokens,
    });
  }
  for (const row of result?.completed ?? []) Object.assign(day(row), {
    requests: safeCount(row.requests), errors: safeCount(row.errors),
  });
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date) || a.key_id.localeCompare(b.key_id, 'en', { sensitivity: 'variant' }));
}
