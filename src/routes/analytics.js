import {verifiedUsagePrincipal} from '../auth/usageIdentity.js';
import { groupGatewayRequests, gatewayRequestTotals, gatewayTodayTotals, gatewayTokenTotals } from '../db/gatewayUsageAggregation.js';
import { getDb } from '../db/client.js';
import { LEGACY_REQUEST_OPERATIONS } from '../db/legacyRequestOperations.js';
import { MAX_PORTFOLIO_DAYS, PORTFOLIO_READ_OPTIONS, portfolioCoverage, portfolioWindow, readPortfolioGatewayOutcomes, readPortfolioTraffic } from '../db/portfolioAnalytics.js';
import { recentLegacyUsageCoverage } from '../db/legacyUsageCoverage.js';
import { getUser } from '../db/users.js';
import { requireAdmin, requireOwner } from '../auth/roles.js';
import { getDailyUsage } from '../middleware/rateLimiter.js';
import { PLANS } from '../config/plans.js';
import { getPlanDailyLimit, getGatewayTokenLimits } from '../redis/systemConfig.js';
import { GATEWAY_CAPABILITY_PROFILES } from '../gateway/capabilityPolicy.js';
import { getSharedAccountUsage } from '../gateway/sharedAccountQuota.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const REQUEST_LOG_FILTER_SCHEMA = {
  model: { type: 'string' },
  status: { type: 'string', enum: ['success', 'error', 'exhausted', 'empty', 'deadline_exceeded', 'cancelled'] },
};

function requestLogFilter({ model, status }) {
  const filter = {};
  if (model) filter.model = model;
  if (status) filter.status = status;
  return filter;
}
const SUPPORT_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$';
const SUPPORT_LOOKUP_MAX_MS = 3000;
const SUPPORT_LOOKUP_FIELDS = {
  _id: 0, request_id: 1, user_email: 1, client_product: 1, model: 1,
  status: 1, latency_ms: 1, latency_measured: 1, retries: 1, created_at: 1,
  'model_routing.requested_mode': 1, 'model_routing.requested_model': 1,
  'model_routing.first_dispatched_model': 1, 'model_routing.last_dispatched_model': 1, 'model_routing.dispatches': 1,
};
const SERVICE_LABELS = {
  web: 'Web App',
  flow: 'AiMagic Flow',
  dictation: 'Dictation',
  interview: 'Interview',
  coatcard: 'Coatcard AI',
  api: 'Developer API',
  legacy: 'Legacy Web API',
};
const SERVICE_ORDER = ['web', 'flow', 'dictation', 'interview', 'api', 'legacy', 'coatcard'];
const TODAY_BASE_FIELDS = ['succeeded', 'failed', 'cancelled', 'observed_tokens', 'estimated_tokens'];
const TODAY_GATEWAY_FIELDS = [...TODAY_BASE_FIELDS, 'attempts', 'unresolved'];
const KNOWN_LEGACY_OPERATIONS = Object.values(LEGACY_REQUEST_OPERATIONS);
const LEGACY_TOTAL_FIELDS = [
  'requests_today', 'requests_last_hour', 'requests_window', 'succeeded', 'failed', 'cancelled', 'observed_tokens',
  ...TODAY_BASE_FIELDS.map(field => 'today_' + field),
];

function todaySummary(fields, row) {
  return Object.fromEntries(fields.map(field => [field, row?.['today_' + field] ?? 0]));
}

// Old zero milliseconds also encoded unmeasured failures. Only a measurement
// flag can distinguish a real new zero; historical positive durations remain usable.
const HAS_LEGACY_LATENCY = { $and: [
  { $isNumber: '$latency_ms' },
  { $gte: ['$latency_ms', 0] },
  { $lte: ['$latency_ms', Number.MAX_SAFE_INTEGER] },
  { $ne: ['$latency_measured', false] },
  { $or: [{ $gt: ['$latency_ms', 0] }, { $eq: ['$latency_measured', true] }] },
] };
const LEGACY_LATENCY = { $cond: [HAS_LEGACY_LATENCY, '$latency_ms', null] };
const LATENCY_SAMPLES = { $sum: { $cond: [HAS_LEGACY_LATENCY, 1, 0] } };

function policyCeilingForProduct(product, overrides) {
  const ops = GATEWAY_CAPABILITY_PROFILES[product];
  if (!ops) return null;
  const entries = Object.values(ops);
  const reqs = entries.map(op => op.limits?.requests).filter(Number.isFinite);
  const tokens = entries.map(op => op.limits?.tokens).filter(Number.isFinite);
  if (!reqs.length || !tokens.length) return null;
  const overriddenTokens = overrides?.[product] ?? Math.max(...tokens);
  return {
    min_requests: Math.min(...reqs),
    max_requests: Math.max(...reqs),
    tokens: overriddenTokens,
  };
}

export async function analyticsRoutes(fastify,{validateUsageIdentity}={}) {
  // GET /v1/logs — paginated request log
  // Users see only their own requests; admins see all.
  fastify.get('/v1/logs', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          limit:  { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
          skip:   { type: 'integer', minimum: 0, default: 0 },
          ...REQUEST_LOG_FILTER_SCHEMA,
          user_email: { type: 'string', format: 'email' },
          request_id: { type: 'string', minLength: 1, maxLength: 128, pattern: SUPPORT_ID_PATTERN },
        },
      },
    },
  }, async (request, reply) => {
    const { limit, skip, user_email, request_id } = request.query;
    const exact = request_id !== undefined;
    if (exact && skip > MAX_LIMIT) return reply.code(400).send({ error: 'Support lookup offset is out of range', code: 'INVALID_REQUEST' });
    const filter = requestLogFilter(request.query);
    // Existing listing access is unchanged. Exact support lookup is cross-account only for owners.
    const canCrossAccount = request.user.role === 'owner' || (!exact && request.user.role === 'admin');
    if (canCrossAccount && user_email) filter.user_email = user_email;
    else if (!canCrossAccount) {
      const ownEmail = request.user.email;
      if (exact && (typeof ownEmail !== 'string' || !ownEmail.trim())) {
        return reply.code(403).send({ error: 'Account required for support lookup', code: 'FORBIDDEN' });
      }
      filter.user_email = ownEmail;
    }
    if (exact) filter.request_id = request_id;

    let db;
    try { db = await getDb(); } catch {
      reply.status(503); return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }
    const collection = db.collection('requests');
    const options = exact ? { projection: SUPPORT_LOOKUP_FIELDS, maxTimeMS: SUPPORT_LOOKUP_MAX_MS } : { projection: { _id: 0 } };
    try {
      const [docs, total] = await Promise.all([
        collection.find(filter, options).sort({ created_at: -1 }).skip(skip).limit(limit).toArray(),
        exact ? collection.countDocuments(filter, { maxTimeMS: SUPPORT_LOOKUP_MAX_MS }) : collection.countDocuments(filter),
      ]);
      return { total, limit, skip, logs: docs };
    } catch (error) {
      if (!exact) throw error;
      return reply.code(503).send({ error: 'Support lookup temporarily unavailable', code: 'DB_UNAVAILABLE' });
    }
  });

  // GET /v1/errors — paginated error log (admin only)
  fastify.get('/v1/errors', {
    preHandler: requireOwner,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
          skip:  { type: 'integer', minimum: 0, default: 0 },
          type:  { type: 'string' },
          model: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const { limit, skip, type, model } = request.query;
    const filter = {};
    if (type)  filter.type  = type;
    if (model) filter.model = model;

    let db;
    try { db = await getDb(); } catch {
      reply.status(503); return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }
    const [docs, total] = await Promise.all([
      db.collection('errors')
        .find(filter, { projection: { _id: 0 } })
        .sort({ timestamp: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db.collection('errors').countDocuments(filter),
    ]);

    return { total, limit, skip, errors: docs };
  });

  // GET /v1/usage — aggregated stats
  // Users see only their own aggregation; admins see global stats.
  fastify.get('/v1/usage', async (request, reply) => {
    let db;
    try { db = await getDb(); } catch {
      reply.status(503); return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }

    const isOwner = request.user.role === 'owner';
    const isAdmin = request.user.role === 'admin';
    const matchStage = (isOwner || isAdmin) ? {} : { user_email: request.user.email };
    const matchFilter = Object.keys(matchStage).length > 0 ? [{ $match: matchStage }] : [];

    // Read each request once. Group by model/status and the fixed, non-identifying modality dimension.
    // Weight by measured samples, not request count, and retain compatible old numeric fallback.
    const groups = await db.collection('requests').aggregate([
      ...matchFilter,
      { $group: {
        _id: { model: '$model', status: '$status', modality: {
          $cond: [{ $in: ['$requested_modality', ['audio', 'text']] }, '$requested_modality', 'unclassified'],
        } },
        count: { $sum: 1 },
        retries: { $sum: '$retries' },
        latency: { $sum: LEGACY_LATENCY },
        samples: LATENCY_SAMPLES,
        maximum: { $max: LEGACY_LATENCY },
      } },
    ]).toArray();
    const byModel = new Map();
    const byStatus = new Map();
    const byRequestedModality = { audio: 0, text: 0, unclassified: 0 };
    const totals = { requests: 0, retries: 0, latency: 0, samples: 0, maximum: 0 };
    for (const row of groups) {
      const { model = null, status = null, modality = null } = row._id;
      byRequestedModality[modality === "audio" || modality === "text" ? modality : "unclassified"] += row.count;
      const item = byModel.get(model) ?? { model, requests: 0, success: 0, latency: 0, samples: 0 };
      item.requests += row.count;
      if (status === 'success') item.success += row.count;
      item.latency += row.latency;
      item.samples += row.samples;
      byModel.set(model, item);
      byStatus.set(status, (byStatus.get(status) ?? 0) + row.count);
      totals.requests += row.count;
      totals.retries += row.retries;
      totals.latency += row.latency;
      totals.samples += row.samples;
      totals.maximum = Math.max(totals.maximum, row.maximum ?? 0);
    }
    const average = ({ latency, samples }) => samples ? Math.round(latency / samples) : 0;

    return {
      overall: groups.length ? {
        total_requests: totals.requests,
        total_retries: totals.retries,
        avg_latency_ms: average(totals),
        max_latency_ms: Math.round(totals.maximum),
        latency_samples: totals.samples,
      } : null,
      by_model: [...byModel.values()].sort((a, b) => b.requests - a.requests).map(item => ({
        model: item.model, requests: item.requests, success: item.success, avg_latency_ms: average(item), latency_samples: item.samples,
      })),
      by_status: Object.fromEntries(byStatus),
      by_requested_modality: byRequestedModality,
      ...(isOwner && { recent_legacy_log_coverage: recentLegacyUsageCoverage() }),
    };
  });

  // GET /v1/analytics/time-series — request counts bucketed by hour or day (admin only)
  fastify.get('/v1/analytics/time-series', {
    preHandler: requireOwner,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          interval: { type: 'string', enum: ['hour', 'day'], default: 'day' },
          scope:    { type: 'string', enum: ['legacy', 'portfolio'] },
          days:     { type: 'integer', minimum: 1, maximum: 90, default: 7 },
        },
      },
    },
  }, async (request, reply) => {
    const { interval, days, scope } = request.query;
    if (scope === 'portfolio') {
      if (days > MAX_PORTFOLIO_DAYS) return reply.code(400).send({ code: 'INVALID_REQUEST', error: 'Portfolio window exceeds 31 days' });
      reply.header('Cache-Control', 'no-store');
      const window = portfolioWindow(days);
      try {
        const buckets = await readPortfolioTraffic(await getDb(), interval, window);
        return { interval, days, scope, coverage: portfolioCoverage(window), buckets };
      } catch {
        return reply.code(503).send({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
      }
    }
    let db;
    try { db = await getDb(); } catch {
      reply.status(503); return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }

    const since = new Date(Date.now() - days * 86400 * 1000);

    const groupId = interval === 'hour'
      ? { year: { $year: '$created_at' }, month: { $month: '$created_at' }, day: { $dayOfMonth: '$created_at' }, hour: { $hour: '$created_at' } }
      : { year: { $year: '$created_at' }, month: { $month: '$created_at' }, day: { $dayOfMonth: '$created_at' } };

    const buckets = await db.collection('requests').aggregate([
      { $match: { created_at: { $gte: since } } },
      {
        $group: {
          _id:      groupId,
          total:    { $sum: 1 },
          success:  { $sum: { $cond: [{ $eq: ['$status', 'success'] }, 1, 0] } },
          errors:   { $sum: { $cond: [{ $ne:  ['$status', 'success'] }, 1, 0] } },
          avg_latency_ms: { $avg: LEGACY_LATENCY },
          latency_samples: LATENCY_SAMPLES,
        },
      },
      { $sort: { '_id.year': 1, '_id.month': 1, '_id.day': 1, '_id.hour': 1 } },
    ]).toArray();

    return { interval, days, buckets };
  });

  // GET /v1/analytics/users — per-user usage stats (admin only)
  fastify.get('/v1/analytics/users', {
    preHandler: requireAdmin,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          days:  { type: 'integer', minimum: 1, maximum: 90,  default: 7  },
        },
      },
    },
  }, async (request, reply) => {
    let db;
    try { db = await getDb(); } catch {
      reply.status(503); return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }

    const { limit, days } = request.query;
    const since = new Date(Date.now() - days * 86400 * 1000);

    const results = await db.collection('requests').aggregate([
      { $match: { created_at: { $gte: since } } },
      {
        $group: {
          _id:            '$user_email',
          total_requests: { $sum: 1 },
          success_count:  { $sum: { $cond: [{ $eq: ['$status', 'success'] }, 1, 0] } },
          error_count:    { $sum: { $cond: [{ $ne:  ['$status', 'success'] }, 1, 0] } },
          avg_latency_ms: { $avg: LEGACY_LATENCY },
          latency_samples: LATENCY_SAMPLES,
          last_request:   { $max: '$created_at' },
        },
      },
      { $sort: { total_requests: -1 } },
      { $limit: limit },
    ]).toArray();

    return { days, users: results.map(r => ({ email: r._id, ...r, _id: undefined })) };
  });

  // GET /v1/analytics/errors/summary — error type breakdown (admin only)
  fastify.get('/v1/analytics/errors/summary', {
    preHandler: requireOwner,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          days: { type: 'integer', minimum: 1, maximum: 90, default: 7 },
          scope: { type: 'string', enum: ['legacy', 'portfolio'] },
        },
      },
    },
  }, async (request, reply) => {
    const { days, scope } = request.query;
    const portfolio = scope === 'portfolio';
    if (portfolio && days > MAX_PORTFOLIO_DAYS) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', error: 'Portfolio window exceeds 31 days' });
    }
    if (portfolio) reply.header('Cache-Control', 'no-store');
    let db;
    try { db = await getDb(); } catch {
      reply.status(503); return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }

    const window = portfolio ? portfolioWindow(days) : null;
    const since = window?.legacyFrom ?? new Date(Date.now() - days * 86400 * 1000);
    const match = { timestamp: { $gte: since, ...(window && { $lt: window.to }) } };
    const readOptions = window ? [PORTFOLIO_READ_OPTIONS] : [];
    try {
      const [byType, byModel, recent, gateway] = await Promise.all([
        db.collection('errors').aggregate([
          { $match: match },
          { $group: { _id: '$type', count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ], ...readOptions).toArray(),
        db.collection('errors').aggregate([
          { $match: match },
          { $group: { _id: '$model', count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ], ...readOptions).toArray(),
        db.collection('errors')
          .find(match, { ...(window && PORTFOLIO_READ_OPTIONS), projection: { _id: 0 } })
          .sort({ timestamp: -1 }).limit(10).toArray(),
        window ? readPortfolioGatewayOutcomes(db, window) : undefined,
      ]);
      return {
        days,
        by_type: Object.fromEntries(byType.map(r => [r._id, r.count])),
        by_model: Object.fromEntries(byModel.map(r => [r._id, r.count])),
        recent,
        ...(window && { scope, coverage: portfolioCoverage(window), gateway }),
      };
    } catch (error) {
      if (!window) throw error;
      return reply.code(503).send({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
    }
  });

  // DELETE /v1/logs — purge request logs older than N days (admin only)
  fastify.delete('/v1/logs', {
    preHandler: requireOwner,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          older_than_days: { type: 'integer', minimum: 1, default: 30 },
        },
      },
    },
  }, async (request, reply) => {
    let db;
    try { db = await getDb(); } catch {
      reply.status(503); return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }

    const cutoff = new Date(Date.now() - request.query.older_than_days * 86400 * 1000);
    const result = await db.collection('requests').deleteMany({ created_at: { $lt: cutoff } });
    return { deleted: result.deletedCount, cutoff };
  });

  // GET /v1/logs/export — CSV export of request logs (owner only)
  fastify.get('/v1/logs/export', {
    preHandler: requireOwner,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          days:  { type: 'integer', minimum: 1, maximum: 90, default: 7 },
          limit: { type: 'integer', minimum: 1, maximum: 10000, default: 5000 },
          ...REQUEST_LOG_FILTER_SCHEMA,
        },
      },
    },
  }, async (request, reply) => {
    let db;
    try { db = await getDb(); } catch {
      reply.status(503); return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }

    const { days, limit } = request.query;
    const since = new Date(Date.now() - days * 86400 * 1000);
    const matches = await db.collection('requests')
      .find({ ...requestLogFilter(request.query), created_at: { $gte: since } }, { projection: { _id: 0 } })
      .sort({ created_at: -1 })
      .limit(limit + 1)
      .toArray();
    const docs = matches.slice(0, limit);

    const headers = ['request_id', 'user_email', 'model', 'status', 'latency_ms', 'retries', 'created_at'];
    const rows = docs.map(d =>
      headers.map(h => {
        const value = d[h] instanceof Date ? d[h].toISOString() : String(d[h] ?? '');
        return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
      }).join(',')
    );

    reply.header('X-Export-Truncated', String(matches.length > limit));
    reply.header('X-Export-Row-Limit', String(limit));
    reply.header('Content-Type', 'text/csv');
    reply.header('Content-Disposition', `attachment; filename="requests-${request.query.days}d.csv"`);
    return [headers.join(','), ...rows].join('\n');
  });

  // GET /v1/quota — real-time daily quota status for the current user.
  // Admins and owners have no daily limit.
  fastify.get('/v1/quota', async (request) => {
    const { email, role } = request.user;

    if (role === 'admin' || role === 'owner') {
      return {
        plan:             role,
        used_today:       0,
        usage_measured:   false,
        limit:            null,
        remaining:        null,
        reset_in_seconds: null,
      };
    }

    // Fetch user plan + custom limit override from DB
    const user = request.accountQuota ?? await getUser(email);
    const plan  = user?.plan ?? 'free';
    const [limit, { used, reset_in_seconds }] = await Promise.all([
      user?.limits?.max_requests_per_day ?? getPlanDailyLimit(plan),
      getDailyUsage(email),
    ]);
    const remaining = Math.max(0, limit - used);

    return {
      plan,
      used_today:       used,
      usage_measured:   true,
      limit,
      remaining,
      reset_in_seconds,
      plan_details:     PLANS[plan] ?? null,
    };
  });

  // GET /v1/usage/services — breakdown of a user's requests and tokens across
  // all services (Web, Flow, Dictation, Interview, and Legacy Web API).
  fastify.get('/v1/usage/services', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          days: { type: 'integer', minimum: 1, maximum: 30, default: 30 },
        },
      },
    },
  }, async (request, reply) => {
    let db;
    try { db = await getDb(); } catch {
      reply.status(503); return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }

    const days = request.query?.days ?? 30;
    const email = request.user.email;
    const gatewayPrincipal=await verifiedUsagePrincipal(request,validateUsageIdentity).catch(()=>null);
    const gatewayCoverage=gatewayPrincipal?'bound-receipts-only':'unavailable';
    const isPrivileged = request.user.role === 'admin' || request.user.role === 'owner';
    const now = Date.now();
    const windowSince = new Date(now - days * 24 * 60 * 60 * 1000);
    const windowUntil = new Date(now);
    const todaySince = new Date(now - 24 * 60 * 60 * 1000);
    const legacyToday = { $gte: ['$created_at', todaySince] };
    const legacySucceeded = { $eq: ['$status', 'success'] };
    const legacyCancelled = { $eq: ['$status', 'cancelled'] };
    const legacyFailed = { $and: [{ $ne: ['$status', 'success'] }, { $ne: ['$status', 'cancelled'] }] };
    const legacyTokens = { $ifNull: ['$usage_metadata.totalTokenCount', 0] };
    const legacyTodaySum = (value, extra) => ({ $sum: { $cond: [
      extra ? { $and: [legacyToday, extra] } : legacyToday, value, 0,
    ] } });
    const hourSince = new Date(now - 60 * 60 * 1000);

    let usage;
    try {
      usage = await Promise.all([
        isPrivileged ? null : request.accountQuota ?? getUser(email).catch(() => null),
        isPrivileged ? Promise.resolve({ used: 0, reset_in_seconds: null }) : getDailyUsage(email).catch(() => ({ used: 0, reset_in_seconds: null })),
        gatewayPrincipal?db.collection('gateway_usage_events').aggregate([
          { $match: { account_id:gatewayPrincipal.accountId,usage_scope_version:1,occurred_at: { $gte: windowSince, $lt: windowUntil } } },
          ...groupGatewayRequests({ attemptsSince: todaySince }),
          {
            $group: {
              _id: { product: '$product', operation: '$operation' },
              requests_window: { $sum: 1 },
              ...gatewayTodayTotals(todaySince),
              requests_last_hour: { $sum: { $cond: [{ $gte: ['$occurred_at', hourSince] }, 1, 0] } },
              ...gatewayRequestTotals(),
              ...gatewayTokenTotals(),
              last_used: { $max: '$occurred_at' },
            },
          },
        ], { maxTimeMS: 3000,readConcern:{level:'majority'},readPreference:'primary' }).toArray():Promise.resolve([]),
        db.collection('requests').aggregate([
          { $match: { user_email: email, created_at: { $gte: windowSince, $lt: windowUntil } } },
          {
            $group: {
              _id: { $cond: [{ $in: ['$operation', KNOWN_LEGACY_OPERATIONS] }, '$operation', 'unknown'] },
              requests_window: { $sum: 1 },
              requests_today: legacyTodaySum(1),
              today_succeeded: legacyTodaySum(1, legacySucceeded),
              today_failed: legacyTodaySum(1, legacyFailed),
              today_cancelled: legacyTodaySum(1, legacyCancelled),
              today_observed_tokens: legacyTodaySum(legacyTokens),
              requests_last_hour: { $sum: { $cond: [{ $gte: ['$created_at', hourSince] }, 1, 0] } },
              succeeded: { $sum: { $cond: [legacySucceeded, 1, 0] } },
              failed: { $sum: { $cond: [legacyFailed, 1, 0] } },
              cancelled: { $sum: { $cond: [legacyCancelled, 1, 0] } },
              observed_tokens: { $sum: legacyTokens },
              last_used: { $max: '$created_at' },
            },
          },
        ], { maxTimeMS: 3000 }).toArray(),
        getGatewayTokenLimits(),
        getSharedAccountUsage(email).catch(() => null),
      ]);
    } catch {
      return reply.code(503).send({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
    }
    const [user, dailyUsage, gatewayRows, legacyRows, tokenOverrides, sharedHourly] = usage;
    if(gatewayPrincipal){const current=await verifiedUsagePrincipal(request,validateUsageIdentity).catch(()=>null);if(!current||current.accountId!==gatewayPrincipal.accountId||current.installationId!==gatewayPrincipal.installationId)return reply.code(401).send({code:'IDENTITY_REAUTH_REQUIRED',error:'Usage identity changed'});}

    const plan = isPrivileged ? request.user.role : (user?.plan ?? 'free');
    const dailyLimit = isPrivileged ? null : (user?.limits?.max_requests_per_day ?? await getPlanDailyLimit(plan).catch(() => null));

    const byService = new Map();
    for (const service of ['web', 'flow', 'dictation', 'interview', 'coatcard']) {
      byService.set(service, {
        service,
        label: SERVICE_LABELS[service],
        quota_scope: 'gateway_hourly',
        requests_today: 0,
        requests_last_hour: 0,
        requests_window: 0,
        attempts: 0,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        unresolved: 0,
        observed_tokens: 0,
        estimated_tokens: 0,
        last_used: null,
        today: todaySummary(TODAY_GATEWAY_FIELDS),
        hourly_limit: policyCeilingForProduct(service, tokenOverrides),
        operations: [],
      });
    }

    for (const row of gatewayRows) {
      const product = row._id?.product;
      const op = row._id?.operation;
      if (!product) continue;
      if (!byService.has(product)) {
        byService.set(product, {
          service: product,
          label: SERVICE_LABELS[product] ?? product,
          quota_scope: 'gateway_hourly',
          requests_today: 0,
          requests_last_hour: 0,
          requests_window: 0,
          attempts: 0,
          succeeded: 0,
          failed: 0,
          cancelled: 0,
          unresolved: 0,
          observed_tokens: 0,
          estimated_tokens: 0,
          last_used: null,
          today: todaySummary(TODAY_GATEWAY_FIELDS),
          hourly_limit: policyCeilingForProduct(product, tokenOverrides),
          operations: [],
        });
      }
      const entry = byService.get(product);
      entry.requests_today += row.requests_today ?? 0;
      entry.requests_last_hour += row.requests_last_hour ?? 0;
      entry.requests_window += row.requests_window ?? 0;
      entry.attempts += row.attempts ?? 0;
      entry.succeeded += row.succeeded ?? 0;
      entry.failed += row.failed ?? 0;
      entry.cancelled += row.cancelled ?? 0;
      entry.unresolved += row.unresolved ?? 0;
      entry.observed_tokens += row.observed_tokens ?? 0;
      entry.estimated_tokens += row.estimated_tokens ?? 0;
      for (const field of TODAY_GATEWAY_FIELDS) entry.today[field] += row['today_' + field] ?? 0;
      if (row.last_used) {
        const iso = row.last_used instanceof Date ? row.last_used.toISOString() : String(row.last_used);
        if (!entry.last_used || iso > entry.last_used) entry.last_used = iso;
      }
      if (op) {
        entry.operations.push({
          operation: op,
          requests: row.requests_window ?? 0,
          requests_today: row.requests_today ?? 0,
        });
      }
    }

    const legacy = { last_used: null, operations: [] };
    for (const row of legacyRows) {
      for (const field of LEGACY_TOTAL_FIELDS) legacy[field] = (legacy[field] ?? 0) + (row[field] ?? 0);
      const lastUsed = row.last_used instanceof Date ? row.last_used.toISOString() : row.last_used;
      if (lastUsed && (!legacy.last_used || lastUsed > legacy.last_used)) legacy.last_used = lastUsed;
      if (row.requests_window > 0) legacy.operations.push({
        operation: KNOWN_LEGACY_OPERATIONS.includes(row._id) ? row._id : 'unknown',
        requests: row.requests_window,
        requests_today: row.requests_today ?? 0,
      });
    }
    byService.set('legacy', {
      service: 'legacy',
      label: SERVICE_LABELS.legacy,
      quota_scope: 'daily_account',
      requests_today: legacy?.requests_today ?? 0,
      requests_last_hour: legacy?.requests_last_hour ?? 0,
      requests_window: legacy?.requests_window ?? 0,
      succeeded: legacy?.succeeded ?? 0,
      failed: legacy?.failed ?? 0,
      cancelled: legacy?.cancelled ?? 0,
      observed_tokens: legacy?.observed_tokens ?? 0,
      estimated_tokens: 0,
      last_used: legacy.last_used,
      today: todaySummary(TODAY_BASE_FIELDS, legacy),
      hourly_limit: null,
      operations: legacy.operations,
    });

    const services = [...byService.values()].map(svc => ({
      ...svc,
      operations_today: svc.operations.filter(row => row.requests_today > 0)
        .sort((a, b) => (b.requests_today - a.requests_today) || (a.operation < b.operation ? -1 : a.operation > b.operation ? 1 : 0))
        .slice(0, 6),
      operations: svc.operations.sort((a, b) => b.requests - a.requests).slice(0, 6),
    })).sort((a, b) => {
      if (b.requests_today !== a.requests_today) return b.requests_today - a.requests_today;
      if (b.requests_window !== a.requests_window) return b.requests_window - a.requests_window;
      const ai = SERVICE_ORDER.indexOf(a.service);
      const bi = SERVICE_ORDER.indexOf(b.service);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });

    if(!gatewayPrincipal)for(const svc of services)if(svc.quota_scope==='gateway_hourly'){for(const key of ['requests_today','requests_last_hour','requests_window','attempts','succeeded','failed','cancelled','unresolved','observed_tokens','estimated_tokens'])svc[key]=null;svc.today=null;}
    const totalToday = services.reduce((sum, s) => sum + (s.requests_today??0), 0);
    const totalWindow = services.reduce((sum, s) => sum + (s.requests_window??0), 0);

    return {
      days,
      gateway_coverage:gatewayCoverage,
      totals_coverage:gatewayPrincipal?'bound-gateway-and-legacy-only':'legacy-only',
      daily_used: dailyUsage.used ?? 0,
      daily_limit: dailyLimit,
      total_requests_today: totalToday,
      total_requests_window: totalWindow,
      shared_hourly: sharedHourly,
      services,
    };
  });
}
