import { recordAuditLog } from '../../db/auditLog.js';
import { encodeDeveloperKeyCursor, listAdminDeveloperKeys, parseDeveloperKeyCursor, revokeDeveloperKey } from '../../db/developerApiKeys.js';
import { setDeveloperApiAccess } from '../../db/users.js';
import { invalidateAccount, invalidateKey } from '../../developer/keyCache.js';
import { configureDeveloperRouteScope } from '../developerRouteScope.js';

const emailSchema = { type: 'string', format: 'email', maxLength: 254 };
const nullableDate = { type: ['string', 'null'], format: 'date-time' };
const keyMetadata = {
  type: 'object',
  properties: {
    key_id: { type: 'string' },
    account_email: { type: 'string' },
    name: { type: 'string' },
    prefix: { type: 'string' },
    scopes: { type: 'array', items: { type: 'string' } },
    created_at: { type: 'string', format: 'date-time' },
    last_used_at: nullableDate,
    revoked_at: nullableDate,
    plan: { type: ['string', 'null'] },
    developer_api_access: { type: 'boolean' },
  },
};

async function invalidateAfterUpdate(invalidate, value, log) {
  try {
    await invalidate(value);
    return true;
  } catch {
    log.warn('[Developer API] Admin cache invalidation failed after update');
    return false;
  }
}

async function finishMutation({ audit, invalidate, target, log }) {
  // Both effects start after the write commits. Cache invalidation can run while the audit insert is pending.
  const [, propagated] = await Promise.all([
    recordAuditLog(audit).catch(() => {
      log.warn('[Developer API] Admin audit insert failed after update');
    }),
    invalidateAfterUpdate(invalidate, target, log),
  ]);
  return propagated;
}

export async function adminDeveloperKeyRoutes(fastify) {
  configureDeveloperRouteScope(fastify, 'admin');

  fastify.get('/v1/admin/developer/keys', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          email: emailSchema,
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          skip: { type: 'integer', minimum: 0, maximum: 10_000, default: 0 },
          cursor: { type: 'string', maxLength: 512 },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: { keys: { type: 'array', items: keyMetadata }, next_cursor: { type: ['string', 'null'] } },
        },
      },
    },
  }, async (request, reply) => {
    const { limit, skip, cursor } = request.query;
    const email = request.query.email?.toLowerCase();
    const before = parseDeveloperKeyCursor(cursor);
    if (before === null || (before && skip > 0)) return reply.code(400).send({
      code: 'INVALID_CURSOR', error: 'Use a valid cursor without a positive skip.',
    });
    const rows = await listAdminDeveloperKeys({ email, limit: limit + 1, skip, cursor: before });
    const keys = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? encodeDeveloperKeyCursor(keys.at(-1)) : null;
    await recordAuditLog({
      actorEmail: request.user.email,
      action: 'developer_key.admin_list',
      targetEmail: email ?? null,
      meta: { limit, skip },
    });
    return reply.header('Cache-Control', 'no-store').send({ keys, next_cursor: nextCursor });
  });

  fastify.delete('/v1/admin/developer/keys/:id', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] },
    },
  }, async (request, reply) => {
    const record = await revokeDeveloperKey({ accountEmail: null, keyId: request.params.id });
    if (!record) {
      return reply.code(404).send({ error: 'Developer API key not found', code: 'NOT_FOUND' });
    }

    const propagated = await finishMutation({
      audit: {
        actorEmail: request.user.email,
        action: 'developer_key.admin_revoke',
        targetEmail: record.account_email,
        meta: { key_id: record.key_id, prefix: record.prefix },
      },
      invalidate: invalidateKey,
      target: record.hash,
      log: request.log,
    });
    if (!propagated) return reply.code(202).send({ revoked: true, cache_invalidation: 'unconfirmed' });
    return reply.code(204).send();
  });

  fastify.put('/v1/admin/developer/access/:email', {
    schema: {
      params: { type: 'object', properties: { email: emailSchema }, required: ['email'] },
      body: {
        type: 'object',
        properties: { enabled: { type: 'boolean' } },
        required: ['enabled'],
        additionalProperties: false,
      },
    },
    preValidation: async (request, reply) => {
      // Fastify's validator can coerce a string or number to a boolean.
      if (typeof request.body?.enabled !== 'boolean') {
        return reply.code(400).send({ error: 'enabled must be a boolean', code: 'INVALID_REQUEST' });
      }
    },
  }, async (request, reply) => {
    const email = request.params.email.toLowerCase();
    const { enabled } = request.body;
    if (!await setDeveloperApiAccess(email, enabled)) {
      return reply.code(404).send({ error: 'Account not found', code: 'NOT_FOUND' });
    }

    await finishMutation({
      audit: {
        actorEmail: request.user.email,
        action: 'developer_key.admin_access',
        targetEmail: email,
        meta: { enabled },
      },
      invalidate: invalidateAccount,
      target: email,
      log: request.log,
    });
    return reply.code(204).send();
  });
}
