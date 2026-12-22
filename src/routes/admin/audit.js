import { listAuditLog } from '../../db/auditLog.js';

const AUDIT_BOUND = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2}))?$/;

function parseAuditBound(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const match = AUDIT_BOUND.exec(value);
  if (!match) return null;
  const [, date, time = '00:00:00', fraction = '', zone = 'Z'] = match;
  const wallTime = date + 'T' + time + '.' + fraction.padEnd(3, '0');
  // Round-trip the written components before applying an offset. Date parsing can normalize Feb 30 or 24:00.
  const utc = new Date(wallTime + 'Z');
  if (!Number.isFinite(utc.getTime()) || utc.toISOString() !== wallTime + 'Z') return null;
  const instant = zone === 'Z' ? utc : new Date(wallTime + zone);
  return Number.isFinite(instant.getTime()) ? instant : null;
}

export async function adminAuditRoutes(fastify) {
  // ── GET /v1/admin/audit-log ────────────────────────────────────────────────
  fastify.get('/v1/admin/audit-log', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          actor_email:  { type: 'string' },
          action:       { type: 'string' },
          target_email: { type: 'string' },
          from:         { type: 'string' },
          to:           { type: 'string' },
          limit:        { type: 'integer', minimum: 1, maximum: 500, default: 100 },
          skip:         { type: 'integer', minimum: 0, default: 0 },
        },
      },
    },
  }, async (request, reply) => {
    const { actor_email, action, target_email, from: rawFrom, to: rawTo, limit, skip } = request.query;
    const from = parseAuditBound(rawFrom);
    const to = parseAuditBound(rawTo);
    if (from === null || to === null || (from && to && from > to)) {
      return reply.code(400).send({ error: 'Invalid audit date range', code: 'INVALID_REQUEST' });
    }
    try {
      return await listAuditLog({
        actorEmail:  actor_email,
        action,
        targetEmail: target_email,
        from,
        to,
        limit,
        skip,
      });
    } catch {
      reply.status(503);
      return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }
  });
}
