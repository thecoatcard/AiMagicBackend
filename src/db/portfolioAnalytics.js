import { groupGatewayRequests, gatewayRequestTotals } from './gatewayUsageAggregation.js';

const DAY_MS = 86_400_000;
const LEGACY_RETENTION_DAYS = 15;
export const MAX_PORTFOLIO_DAYS = 31;
export const PORTFOLIO_READ_OPTIONS = { maxTimeMS: 3000 };
const LEGACY_FAILURES = ['error', 'empty', 'exhausted', 'deadline_exceeded'];

export function portfolioWindow(days, now = new Date()) {
  const to = now;
  const from = new Date(to.getTime() - days * DAY_MS);
  const legacyFrom = new Date(Math.max(from.getTime(), to.getTime() - LEGACY_RETENTION_DAYS * DAY_MS));
  return { from, to, legacyFrom };
}

export function portfolioCoverage({ from, to, legacyFrom }) {
  return {
    from: from.toISOString(), to: to.toISOString(), legacy_from: legacyFrom.toISOString(),
    legacy_retention_days: LEGACY_RETENTION_DAYS, gateway: 'recorded_only', latency: 'legacy_only',
  };
}

function bucketId(interval, timestamp) {
  return {
    year: { $year: timestamp }, month: { $month: timestamp }, day: { $dayOfMonth: timestamp },
    ...(interval === 'hour' && { hour: { $hour: timestamp } }),
  };
}

const eq = (a, b) => ({ $eq: [a, b] });
const attributed = field => ({ $and: [eq({ $type: field }, 'string'), { $ne: [field, ''] }] });
const count = condition => ({ $sum: { $cond: [condition, 1, 0] } });

function gatewayRequests(window) {
  return [ { $match: { occurred_at: { $gte: window.from, $lt: window.to }, $expr: attributed('$account_email') } },
    ...groupGatewayRequests() ];
}

function legacyRequests(window) {
  // Legacy workers may write more than one terminal-looking row for the same request.
  // Use its latest captured legacy outcome, keeping anonymous/internal calls out of the portfolio.
  return [
    { $match: { created_at: { $gte: window.legacyFrom, $lt: window.to }, $expr: attributed('$user_email') } },
    { $sort: { created_at: -1, _id: -1 } },
    { $group: {
      _id: {
        account: { $toLower: '$user_email' },
        request: { $cond: [{ $and: [eq({ $type: '$request_id' }, 'string'), { $ne: ['$request_id', ''] }] }, '$request_id', '$_id'] },
      },
      created_at: { $first: '$created_at' }, status: { $first: '$status' }, latency_ms: { $first: '$latency_ms' },
    } },
  ];
}

function mergeBuckets(legacy, gateway) {
  const buckets = new Map();
  function get(id) {
    const key = JSON.stringify([id.year, id.month, id.day, id.hour ?? null]);
    if (!buckets.has(key)) buckets.set(key, {
      _id: id, total: 0, success: 0, errors: 0, avg_latency_ms: null,
      cancelled: 0, unresolved: 0, legacy_requests: 0, gateway_requests: 0, gateway_attempts: 0,
    });
    return buckets.get(key);
  }
  for (const row of legacy) {
    const bucket = get(row._id);
    Object.assign(bucket, {
      total: row.total, legacy_requests: row.total, success: row.success, errors: row.errors,
      cancelled: row.cancelled, unresolved: row.unresolved, avg_latency_ms: row.avg_latency_ms ?? null,
    });
  }
  for (const row of gateway) {
    const bucket = get(row._id);
    bucket.total += row.requests;
    bucket.success += row.succeeded;
    bucket.errors += row.failed;
    bucket.cancelled += row.cancelled;
    bucket.unresolved += row.unresolved;
    bucket.gateway_requests = row.requests;
    bucket.gateway_attempts = row.attempts;
  }
  return [...buckets.values()].sort(({ _id: a }, { _id: b }) =>
    a.year - b.year || a.month - b.month || a.day - b.day || (a.hour ?? 0) - (b.hour ?? 0));
}

export async function readPortfolioTraffic(db, interval, window) {
  // The route families have distinct writers: legacy sync/stream/BullMQ log to requests;
  // typed HTTP/developer/live use gateway_usage_events. No source mirrors the other.
  // Merge bounded time buckets, not per-request rows or attempt latencies across sources.
  const [legacy, gateway] = await Promise.all([
    db.collection('requests').aggregate([
      ...legacyRequests(window),
      { $group: {
        _id: bucketId(interval, '$created_at'),
        total: { $sum: 1 }, success: count(eq('$status', 'success')),
        errors: count({ $in: ['$status', LEGACY_FAILURES] }), cancelled: count(eq('$status', 'cancelled')),
        unresolved: count({ $not: [{ $in: ['$status', ['success', 'cancelled', ...LEGACY_FAILURES]] }] }),
        avg_latency_ms: { $avg: '$latency_ms' },
      } },
    ], PORTFOLIO_READ_OPTIONS).toArray(),
    db.collection('gateway_usage_events').aggregate([
      ...gatewayRequests(window),
      { $group: { _id: bucketId(interval, '$occurred_at'), ...gatewayRequestTotals() } },
    ], PORTFOLIO_READ_OPTIONS).toArray(),
  ]);
  return mergeBuckets(legacy, gateway);
}

export async function readPortfolioGatewayOutcomes(db, window) {
  const [row] = await db.collection('gateway_usage_events').aggregate([
    ...gatewayRequests(window),
    { $group: { _id: null, ...gatewayRequestTotals() } },
  ], PORTFOLIO_READ_OPTIONS).toArray();
  return Object.fromEntries(['requests', 'attempts', 'succeeded', 'failed', 'cancelled', 'unresolved']
    .map(field => [field, row?.[field] ?? 0]));
}
