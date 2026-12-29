import { createHash } from 'node:crypto';
import { getDb } from '../../db/client.js';
import { withRelayAudioSource } from '../../db/gatewayUsageEvents.js';
import { groupGatewayRequests, gatewayRequestTotals, gatewayTokenTotals } from '../../db/gatewayUsageAggregation.js';
import { reportedCoatcardAppVersion } from '../../gateway/reportedAppVersion.js';
import { config } from '../../config.js';
import { coverageShadowSnapshot, evaluateOpsShadow } from '../../gateway/opsShadowPlaybook.js';

const PRODUCTS = new Set(['web', 'flow', 'interview', 'dictation', 'coatcard', 'api', 'flow_android']);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const MAX_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const READ_OPTIONS = { maxTimeMS: 3000 };
const USER_LIMIT = 100;
const MAX_USER_CURSOR = 3072;
const MAX_EVENT_CURSOR = 256;
const EVENT_ID = /^attempt-final:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function cursorScope(from, to, filter) {
  return createHash('sha256').update(JSON.stringify([
    from.toISOString(), to.toISOString(), filter.product ?? null, filter.account_email ?? null,
  ])).digest('base64url');
}

function decodeCursor(value, scope, maxLength) {
  if (typeof value !== 'string' || !value || value.length > maxLength || !/^[\w-]+$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) return null;
    const parsed = JSON.parse(bytes.toString('utf8'));
    return Array.isArray(parsed) && parsed.length === 3 && parsed[0] === scope ? parsed.slice(1) : null;
  } catch {
    return null;
  }
}

function decodeUserCursor(value, scope) {
  const [requests, email] = decodeCursor(value, scope, MAX_USER_CURSOR) ?? [];
  if (!Number.isSafeInteger(requests) || requests < 1 || typeof email !== 'string'
    || email.length > 320 || (email && !/^[^\s@]+@[^\s@]+$/.test(email))) return null;
  return { requests, email };
}

function decodeEventCursor(value, scope, from, to) {
  const [time, id] = decodeCursor(value, scope, MAX_EVENT_CURSOR) ?? [];
  if (typeof time !== 'string' || !time || typeof id !== 'string' || !EVENT_ID.test(id)) return null;
  const occurredAt = parseDate(time, null);
  return occurredAt && occurredAt >= from && occurredAt < to ? { occurredAt, id } : null;
}

function encodeEventCursor(event, scope) {
  if (!(event.occurred_at instanceof Date) || typeof event._id !== 'string' || !EVENT_ID.test(event._id)) {
    throw new TypeError('Invalid stored attempt event cursor');
  }
  return Buffer.from(JSON.stringify([scope, event.occurred_at.toISOString(), event._id])).toString('base64url');
}

function encodeUserCursor(row, scope) {
  return Buffer.from(JSON.stringify([scope, row.requests, row._id ?? ''])).toString('base64url');
}

function parseDate(value, fallback) {
  if (!value) return fallback;
  if (typeof value !== 'string' || !ISO_UTC.test(value)) return null;
  const d = new Date(value);
  const normalized = value.includes('.') ? value : value.replace('Z', '.000Z');
  return Number.isFinite(d.getTime()) && d.toISOString() === normalized ? d : null;
}

/** Count logical recorded IDs within each independent ledger; one request may emit several attempts. */
async function countRecordedRequests(collection, filter, emailField) {
  const rows = await collection.aggregate([
    { $match: {
      ...filter,
      request_id: { $type: 'string', $ne: '' },
      ...(!(emailField in filter) && { [emailField]: { $type: 'string', $ne: '' } }),
    } },
    { $group: { _id: { account: '$' + emailField, request: '$request_id' } } },
    { $count: 'requests' },
  ], READ_OPTIONS).toArray();
  const count = rows[0]?.requests ?? 0;
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid recorded request count');
  return count;
}

async function coatcardCoverage(db, filter, from, to) {
  const email = filter.account_email;
  const unavailable = {
    product: 'coatcard', coverage: 'unavailable',
    recorded_legacy_requests: null, recorded_gateway_requests: null, total_recorded_requests: null,
  };
  try {
    const [legacy, gateway] = await Promise.all([
      countRecordedRequests(db.collection('requests'), {
        client_product: 'coatcard',
        created_at: { $gte: from, $lt: to },
        ...(email && { user_email: email }),
      }, 'user_email'),
      countRecordedRequests(db.collection('gateway_usage_events'), { ...filter, product: 'coatcard' }, 'account_email'),
    ]);
    return {
      product: 'coatcard', coverage: 'attributed_only',
      recorded_legacy_requests: legacy, recorded_gateway_requests: gateway,
      total_recorded_requests: legacy + gateway,
    };
  } catch { return unavailable; }
}

/**
 * Admin-only view of durable /v1/ai/* usage across all users and products
 * (web, flow, interview, dictation). Never exposes provider keys or credential IDs.
 */
export async function adminGatewayUsageRoutes(fastify) {
  fastify.get('/v1/admin/ai/usage', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const q = request.query ?? {};
    const canViewReportedVersion = request.user?.role === 'owner' &&
      !request.user.impersonated && !request.user.supportSession;
    const now = new Date();
    const to = parseDate(q.to, now);
    const from = to && parseDate(q.from, new Date(to.getTime() - 7 * 24 * 60 * 60 * 1000));
    if (!from || !to || to <= from || to.getTime() - from.getTime() > MAX_WINDOW_MS) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', error: 'Invalid date window (max 31 days)' });
    }
    if (q.product && !PRODUCTS.has(q.product)) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', error: 'Invalid product filter' });
    }
    const limit = Math.min(Math.max(parseInt(q.limit ?? '50', 10) || 50, 1), 200);

    const filter = { occurred_at: { $gte: from, $lt: to } };
    if (q.product) filter.product = q.product;
    if (typeof q.email === 'string' && q.email.trim()) {
      filter.account_email = q.email.trim().toLowerCase();
    }

    const userLimit = q.user_limit === undefined ? USER_LIMIT : (
      typeof q.user_limit === 'string' && /^[1-9]\d{0,2}$/.test(q.user_limit) ? Number(q.user_limit) : 0
    );
    if (userLimit < 1 || userLimit > USER_LIMIT) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', error: 'Invalid user page size (max 100)' });
    }
    const scope = cursorScope(from, to, filter);
    const cursor = q.user_cursor === undefined ? null : decodeUserCursor(q.user_cursor, scope);
    if (q.user_cursor !== undefined && (!q.from || !q.to || !cursor)) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', error: 'Invalid account page cursor for this window and filters' });
    }

    const eventCursor = q.event_cursor === undefined ? null : decodeEventCursor(q.event_cursor, scope, from, to);
    if (q.event_cursor !== undefined && (!q.from || !q.to || !eventCursor)) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', error: 'Invalid event page cursor for this window and filters' });
    }
    const eventFilter = eventCursor ? { ...filter, $or: [
      { occurred_at: { $lt: eventCursor.occurredAt } },
      { occurred_at: eventCursor.occurredAt, _id: { $lt: eventCursor.id } },
    ] } : filter;

    try {
      const db = await getDb();
      const col = db.collection('gateway_usage_events');
      const [eventRows, byProductRaw, byUserPage] = await Promise.all([
        col.find(eventFilter, {
          ...READ_OPTIONS,
          projection: {
            _id: 1, request_id: 1, account_email: 1, product: 1, operation: 1,
            status: 1, occurred_at: 1, latency_ms: 1, retries: 1, usage: 1,
            ...(canViewReportedVersion && { reported_app_version: 1 }),
          },
        }).sort({ occurred_at: -1, _id: -1 }).limit(limit + 1).toArray(),
        col.aggregate([
          { $match: filter },
         ...groupGatewayRequests(),
          {
            $group: {
              _id: '$product',
              ...gatewayRequestTotals(),
              ...gatewayTokenTotals(),
            },
          },
          { $sort: { requests: -1 } },
        ], READ_OPTIONS).toArray(),
        col.aggregate([
          { $match: filter },
         ...groupGatewayRequests(),
          {
            $group: {
              _id: '$account_email',
              ...gatewayRequestTotals(),
              ...gatewayTokenTotals(),
              products: { $addToSet: '$product' },
              last_active: { $max: '$occurred_at' },
            },
          },
          { $facet: {
            counts: [{ $count: 'total' }],
            rows: [
              { $set: { page_email: { $ifNull: ['$_id', ''] } } },
              ...(cursor ? [{ $match: { $expr: { $or: [
                { $lt: ['$requests', cursor.requests] },
                { $and: [{ $eq: ['$requests', cursor.requests] }, { $gt: ['$page_email', { $literal: cursor.email }] }] },
              ] } } }] : []),
              { $sort: { requests: -1, page_email: 1 } },
              { $limit: userLimit + 1 },
            ],
          } },
        ], { ...READ_OPTIONS, collation: { locale: 'simple' } }).toArray(),
      ]);

      const hasMoreEvents = eventRows.length > limit;
      const events = eventRows.slice(0, limit);
      const { rows = [], counts = [] } = byUserPage[0] ?? {};
      const byUserRaw = rows.slice(0, userLimit);
      const hasMoreUsers = rows.length > userLimit;
      const totals = byProductRaw.reduce((acc, row) => ({
        total_requests: acc.total_requests + row.requests,
        total_attempts: acc.total_attempts + (row.attempts ?? 0),
        succeeded: acc.succeeded + row.succeeded,
        failed: acc.failed + row.failed,
        cancelled: acc.cancelled + row.cancelled,
        unresolved: acc.unresolved + row.unresolved,
        observed_tokens: acc.observed_tokens + row.observed_tokens,
        estimated_tokens: acc.estimated_tokens + row.estimated_tokens,
      }), {
        total_requests: 0, total_attempts: 0, succeeded: 0, failed: 0, cancelled: 0, unresolved: 0,
        observed_tokens: 0, estimated_tokens: 0,
      });

      return {
        from: from.toISOString(),
        to: to.toISOString(),
        totals,
        ...(config.gatewayDecisionShadowEnabled && q.include_shadow === '1' && canViewReportedVersion && !filter.account_email && {
          shadow_coverage: (() => {
            const snapshot = coverageShadowSnapshot(totals, to.getTime());
            if (!snapshot) return { status: 'insufficient_evidence' };
            const { status, baseline } = evaluateOpsShadow(snapshot);
            return { status, ...(baseline && { baseline }) };
          })(),
        }),
        ...((!q.product || q.product === 'coatcard') && { product_coverage: await coatcardCoverage(db, filter, from, to) }),
        by_product: byProductRaw.map(r => ({
          product: r._id,
          requests: r.requests,
          attempts: r.attempts ?? 0,
          succeeded: r.succeeded,
          failed: r.failed,
          cancelled: r.cancelled,
          unresolved: r.unresolved,
          observed_tokens: r.observed_tokens,
          estimated_tokens: r.estimated_tokens,
        })),
        by_user_page: {
          total: counts[0]?.total ?? 0,
          has_more: hasMoreUsers,
          next_cursor: hasMoreUsers ? encodeUserCursor(byUserRaw.at(-1), scope) : null,
        },
        by_user: byUserRaw.map(r => ({
          email: r._id,
          requests: r.requests,
          attempts: r.attempts ?? 0,
          succeeded: r.succeeded,
          failed: r.failed,
          cancelled: r.cancelled ?? 0,
          unresolved: r.unresolved ?? 0,
          products: [...(r.products ?? [])].sort(),
          observed_tokens: r.observed_tokens,
          estimated_tokens: r.estimated_tokens,
          last_active: r.last_active instanceof Date ? r.last_active.toISOString() : null,
        })),
        recent_events_page: {
          has_more: hasMoreEvents,
          next_cursor: hasMoreEvents ? encodeEventCursor(events.at(-1), scope) : null,
        },
        recent_events: events.map(e => ({
          event_id: e._id,
          request_id: e.request_id,
          email: e.account_email,
          product: e.product,
          operation: e.operation,
          status: e.status,
          occurred_at: e.occurred_at instanceof Date ? e.occurred_at.toISOString() : e.occurred_at,
          latency_ms: e.latency_ms ?? null,
          retries: e.retries ?? 0,
          usage: withRelayAudioSource(e.usage ?? null),
          ...(canViewReportedVersion && {
            reported_app_version: reportedCoatcardAppVersion(e.product, e.reported_app_version),
          }),
        })),
      };
    } catch {
      return reply.code(503).send({ code: 'GATEWAY_UNAVAILABLE', error: 'Admin usage analytics temporarily unavailable' });
    }
  });
}
