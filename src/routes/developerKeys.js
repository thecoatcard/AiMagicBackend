import { writeAuditLog } from '../db/auditLog.js';
import { credentialAccountId } from '../auth/credentialIdentity.js';
import {
  createDeveloperKey, listDeveloperKeys, revokeDeveloperKey, rotateDeveloperKey,
  encodeDeveloperKeyCursor, parseDeveloperKeyCursor,
} from '../db/developerApiKeys.js';
import { summarizeDeveloperUsage } from '../db/gatewayUsageReads.js';
import { getUser } from '../db/users.js';
import { canUseDeveloperApi } from '../developer/access.js';
import { isDeveloperApiEnabled, isDeveloperApiPublic } from '../developer/runtimeFlags.js';
import { invalidateKey } from '../developer/keyCache.js';
import { USAGE_MAX_RANGE_DAYS } from '../developer/limits.js';
import { configureDeveloperRouteScope } from './developerRouteScope.js';

const keyProperties = {
  key_id: { type: 'string' },
  name: { type: 'string' },
  prefix: { type: 'string' },
  scopes: { type: 'array', items: { type: 'string' } },
  created_at: { type: 'string', format: 'date-time' },
};
const nameSchema = { type: 'string', minLength: 1, maxLength: 64, pattern: '\\S' };
const nullableDate = { type: ['string', 'null'], format: 'date-time' };
const idParams = requiredObject({ id: { type: 'string', minLength: 1 } });
const keyMetadata = requiredObject({
  ...keyProperties,
  last_used_at: nullableDate,
  revoked_at: nullableDate,
});
const disclosedKey = requiredObject({ key: { type: 'string' }, ...keyProperties });
const propagation = { type: 'string', const: 'unconfirmed' };
const rotatedKey = { ...disclosedKey, properties: { ...disclosedKey.properties, cache_invalidation: propagation } };
const pendingRevocation = requiredObject({ revoked: { type: 'boolean', const: true }, cache_invalidation: propagation });
const DAY_MS = 24 * 60 * 60 * 1000;
const usageDate = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const usageCount = { type: 'integer', minimum: 0 };
const usageResponse = requiredObject({
  timezone: { type: 'string', const: 'UTC' },
  days: {
    type: 'array',
    items: requiredObject({
      date: usageDate,
      key_id: keyProperties.key_id,
      requests: usageCount,
      prompt_tokens: usageCount,
      completion_tokens: usageCount,
      errors: usageCount,
    }),
  },
});
const errorResponse = {
  type: 'object',
  required: ['error'],
  properties: {
    error: { type: 'string' },
    code: { type: 'string' },
    message: { type: 'string' },
    statusCode: { type: 'integer' },
  },
};
const commonErrors = {
  401: errorResponse,
  403: errorResponse,
  404: errorResponse,
  500: errorResponse,
  503: errorResponse,
  default: errorResponse,
};

function requiredObject(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

function publicKeyMetadata({ key_id, name, prefix, scopes, created_at }) {
  return { key_id, name, prefix, scopes, created_at };
}

function credentialScope(account) {
  const accountId = credentialAccountId(account);
  return accountId ? { accountId, retired: account.has_retirement === true } : {};
}

async function requireDeveloperAccess(request, reply) {
  const account = await getUser(request.user.email, { authOnly: true });
  const access = canUseDeveloperApi(account, { publicAccess: await isDeveloperApiPublic() });
  request.developerCredentialScope = credentialScope(account);
  if (!access.allowed) {
    return reply.code(403).send({ error: 'Developer API access requires an eligible account', code: 'premium_required' });
  }
}

function auditKeyChange(email, action, { key_id, prefix }) {
  writeAuditLog({ actorEmail: email, action, targetEmail: email, meta: { key_id, prefix } });
}

async function invalidateChangedKey(hash, log) {
  try {
    await invalidateKey(hash);
    return true;
  } catch {
    log.warn('[Developer API] Key cache invalidation failed after key update');
    return false;
  }
}

function keyNotFound(reply) {
  return reply.code(404).send({ error: 'Developer API key not found', code: 'NOT_FOUND' });
}

function utcDay(value) {
  const iso = `${value}T00:00:00.000Z`;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString() === iso ? date : null;
}

export async function developerKeyRoutes(fastify) {
  configureDeveloperRouteScope(fastify, 'console', { skipPaths: ['/v1/developer/status'] });

  // Authenticated users can see whether the console is temporarily disabled by its owner.
  fastify.get('/v1/developer/status', async (_request, reply) =>
    reply.header('Cache-Control', 'no-store').send({ enabled: await isDeveloperApiEnabled() }));

  fastify.get('/v1/developer/keys', {
    schema: {
      querystring: { type: 'object', properties: {
        cursor: { type: 'string', maxLength: 512 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
      } },
      response: {
        200: requiredObject({
          keys: { type: 'array', items: keyMetadata },
          next_cursor: { type: ['string', 'null'] },
          access: {
            type: 'object',
            required: ['allowed'],
            additionalProperties: false,
            properties: { allowed: { type: 'boolean' }, code: { type: 'string' } },
          },
        }),
        ...commonErrors,
      },
    },
  }, async (request, reply) => {
    const email = request.user.email;
    const account = await getUser(email, { authOnly: true });
    const access = canUseDeveloperApi(account, { publicAccess: await isDeveloperApiPublic() });
    const identity = credentialScope(account);
    // An active user who loses entitlement can still identify and revoke their own active keys.
    // Account/session and deployment gates remain unchanged.
    const { cursor, limit } = request.query;
    const before = parseDeveloperKeyCursor(cursor);
    if (before === null) return reply.code(400).send({ code: 'INVALID_CURSOR', error: 'Invalid developer key cursor' });
    let records = [];
    let nextCursor = null;
    if (account?.status === 'active') {
      const [active, history] = await Promise.all([
        (!access.allowed || !before) ? listDeveloperKeys(email, { activeOnly: true, ...identity }) : [],
        access.allowed ? listDeveloperKeys(email, { historyOnly: true, cursor: before, limit: limit + 1, ...identity }) : [],
      ]);
      const page = history.slice(0, limit);
      if (history.length > limit) nextCursor = encodeDeveloperKeyCursor(page.at(-1));
      records = [...active.sort((a, b) => new Date(b.created_at) - new Date(a.created_at)), ...page];
    }
    reply.header('Cache-Control', 'no-store');
    return {
      next_cursor: nextCursor,
      keys: records.map(record => ({
        ...publicKeyMetadata(record),
        last_used_at: record.last_used_at ?? null,
        revoked_at: record.revoked_at ?? null,
      })),
      access,
    };
  });

  fastify.post('/v1/developer/keys', {
    schema: {
      body: requiredObject({ name: nameSchema }),
      response: { 201: disclosedKey, 400: errorResponse, 409: errorResponse, ...commonErrors },
    },
    preValidation: async (request, reply) => {
      const name = typeof request.body?.name === 'string' ? request.body.name.trim() : '';
      // Match the database length check and reject values Fastify could coerce.
      if (!name || name.length > nameSchema.maxLength) {
        return reply.code(400).send({ error: 'name must be 1 to 64 characters', code: 'INVALID_REQUEST' });
      }
      request.body.name = name;
    },
    preHandler: requireDeveloperAccess,
  }, async (request, reply) => {
    const accountEmail = request.user.email;
    let result;
    try {
      result = await createDeveloperKey({ accountEmail, name: request.body.name, ...request.developerCredentialScope });
    } catch (error) {
      if (error?.code !== 'KEY_LIMIT') throw error;
      return reply.code(409).send({ error: 'Account has reached its active developer API key limit', code: 'KEY_LIMIT' });
    }

    const { key, record } = result;
    auditKeyChange(accountEmail, 'developer_key.create', record);
    return reply.code(201).header('Cache-Control', 'no-store').send({ key, ...publicKeyMetadata(record) });
  });

  fastify.post('/v1/developer/keys/:id/rotate', {
    schema: {
      params: idParams,
      response: { 200: rotatedKey, 400: errorResponse, ...commonErrors },
    },
    preHandler: requireDeveloperAccess,
  }, async (request, reply) => {
    const accountEmail = request.user.email;
    const result = await rotateDeveloperKey({ accountEmail, keyId: request.params.id, ...request.developerCredentialScope });
    if (!result) return keyNotFound(reply);

    const { key, record, previousHash } = result;
    auditKeyChange(accountEmail, 'developer_key.rotate', record);
    const propagated = await invalidateChangedKey(previousHash, request.log);
    return reply.header('Cache-Control', 'no-store').send({
      key, ...publicKeyMetadata(record), ...(!propagated && { cache_invalidation: 'unconfirmed' }),
    });
  });

  fastify.delete('/v1/developer/keys/:id', {
    schema: {
      params: idParams,
      response: { 202: pendingRevocation, 204: { type: 'null' }, 400: errorResponse, ...commonErrors },
    },
  }, async (request, reply) => {
    const accountEmail = request.user.email;
    const account = await getUser(accountEmail, { authOnly: true });
    if (account?.status !== 'active') return keyNotFound(reply);
    const record = await revokeDeveloperKey({ accountEmail, keyId: request.params.id, ...credentialScope(account) });
    if (!record) return keyNotFound(reply);

    auditKeyChange(accountEmail, 'developer_key.revoke', record);
    if (!await invalidateChangedKey(record.hash, request.log)) {
      return reply.code(202).send({ revoked: true, cache_invalidation: 'unconfirmed' });
    }
    return reply.code(204).send();
  });

  fastify.get('/v1/developer/usage', {
    schema: {
      querystring: {
        type: 'object',
        required: ['from', 'to'],
        properties: {
          from: usageDate,
          to: usageDate,
          key_id: { type: 'string', minLength: 1 },
        },
      },
      response: { 200: usageResponse, 400: errorResponse, ...commonErrors },
    },
    preHandler: requireDeveloperAccess,
  }, async (request, reply) => {
    const { from, to, key_id: keyId } = request.query;
    const start = utcDay(from);
    const lastDay = utcDay(to);
    if (!start || !lastDay || lastDay < start || lastDay - start >= USAGE_MAX_RANGE_DAYS * DAY_MS) {
      return reply.code(400).send({
        error: `from and to must be UTC dates within an inclusive range of at most ${USAGE_MAX_RANGE_DAYS} days`,
        code: 'INVALID_REQUEST',
      });
    }
    const end = new Date(lastDay.getTime() + DAY_MS);
    const days = await summarizeDeveloperUsage(request.user.email, { start, end, keyId });
    return { timezone: 'UTC', days };
  });
}
