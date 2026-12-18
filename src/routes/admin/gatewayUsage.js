import { getDb } from '../../db/client.js';
import { reportedCoatcardAppVersion } from '../../gateway/reportedAppVersion.js';
import { config } from '../../config.js';
import { coverageShadowSnapshot, evaluateOpsShadow } from '../../gateway/opsShadowPlaybook.js';

const PRODUCTS = new Set(['web', 'flow', 'interview', 'dictation', 'coatcard']);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const MAX_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const READ_OPTIONS = { maxTimeMS: 3000 };

function parseDate(value, fallback) {
  if (!value) return fallback;
  if (typeof value !== 'string' || !ISO_UTC.test(value)) return null;
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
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
    const from = parseDate(q.from, new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000));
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

    try {
      const db = await getDb();
      const col = db.collection('gateway_usage_events');
      const [events, byProductRaw, byUserRaw] = await Promise.all([
        col.find(filter, {
          ...READ_OPTIONS,
          projection: {
            _id: 1, request_id: 1, account_email: 1, product: 1, operation: 1,
            status: 1, occurred_at: 1, latency_ms: 1, retries: 1, usage: 1,
            ...(canViewReportedVersion && { reported_app_version: 1 }),
          },
        }).sort({ occurred_at: -1, _id: -1 }).limit(limit).toArray(),
        col.aggregate([
          { $match: filter },
          {
            $group: {
              _id: '$product',
              requests: { $sum: 1 },
              succeeded: { $sum: { $cond: [{ $eq: ['$status', 'SUCCEEDED'] }, 1, 0] } },
              failed: { $sum: { $cond: [{ $eq: ['$status', 'FAILED'] }, 1, 0] } },
              cancelled: { $sum: { $cond: [{ $eq: ['$status', 'CANCELLED'] }, 1, 0] } },
              unresolved: { $sum: { $cond: [{ $eq: ['$status', 'UNRESOLVED'] }, 1, 0] } },
              observed_tokens: {
                $sum: { $cond: [{ $eq: ['$usage.source', 'observed'] }, { $ifNull: ['$usage.total_tokens', 0] }, 0] },
              },
              estimated_tokens: {
                $sum: { $cond: [{ $eq: ['$usage.source', 'estimated'] }, { $ifNull: ['$usage.total_tokens', 0] }, 0] },
              },
            },
          },
          { $sort: { requests: -1 } },
        ], READ_OPTIONS).toArray(),
        col.aggregate([
          { $match: filter },
          {
            $group: {
              _id: '$account_email',
              requests: { $sum: 1 },
              succeeded: { $sum: { $cond: [{ $eq: ['$status', 'SUCCEEDED'] }, 1, 0] } },
              failed: { $sum: { $cond: [{ $eq: ['$status', 'FAILED'] }, 1, 0] } },
              products: { $addToSet: '$product' },
              observed_tokens: {
                $sum: { $cond: [{ $eq: ['$usage.source', 'observed'] }, { $ifNull: ['$usage.total_tokens', 0] }, 0] },
              },
              estimated_tokens: {
                $sum: { $cond: [{ $eq: ['$usage.source', 'estimated'] }, { $ifNull: ['$usage.total_tokens', 0] }, 0] },
              },
              last_active: { $max: '$occurred_at' },
            },
          },
          { $sort: { requests: -1 } },
          { $limit: 100 },
        ], READ_OPTIONS).toArray(),
      ]);

      const totals = byProductRaw.reduce((acc, row) => ({
        total_requests: acc.total_requests + row.requests,
        succeeded: acc.succeeded + row.succeeded,
        failed: acc.failed + row.failed,
        cancelled: acc.cancelled + row.cancelled,
        unresolved: acc.unresolved + row.unresolved,
        observed_tokens: acc.observed_tokens + row.observed_tokens,
        estimated_tokens: acc.estimated_tokens + row.estimated_tokens,
      }), {
        total_requests: 0, succeeded: 0, failed: 0, cancelled: 0, unresolved: 0,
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
          succeeded: r.succeeded,
          failed: r.failed,
          cancelled: r.cancelled,
          unresolved: r.unresolved,
          observed_tokens: r.observed_tokens,
          estimated_tokens: r.estimated_tokens,
        })),
        by_user: byUserRaw.map(r => ({
          email: r._id,
          requests: r.requests,
          succeeded: r.succeeded,
          failed: r.failed,
          products: [...(r.products ?? [])].sort(),
          observed_tokens: r.observed_tokens,
          estimated_tokens: r.estimated_tokens,
          last_active: r.last_active instanceof Date ? r.last_active.toISOString() : null,
        })),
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
          usage: e.usage ?? null,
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
