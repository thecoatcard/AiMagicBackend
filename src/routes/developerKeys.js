import { writeAuditLog } from '../db/auditLog.js';
import {
  createDeveloperKey, listDeveloperKeys, revokeDeveloperKey, rotateDeveloperKey,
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

async function getAccess(email) {
  return canUseDeveloperApi(await getUser(email), { publicAccess: await isDeveloperApiPublic() });
}

async function requireDeveloperAccess(request, reply) {
  const access = await getAccess(request.user.email);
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
  } catch {
    log.warn('[Developer API] Key cache invalidation failed after key update');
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
      response: {
        200: requiredObject({
          keys: { type: 'array', items: keyMetadata },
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
  }, async (request) => {
    const email = request.user.email;
    const access = await getAccess(email);
    const records = access.allowed ? await listDeveloperKeys(email) : [];
    return {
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
      result = await createDeveloperKey({ accountEmail, name: request.body.name });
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
      response: { 200: disclosedKey, 400: errorResponse, ...commonErrors },
    },
    preHandler: requireDeveloperAccess,
  }, async (request, reply) => {
    const accountEmail = request.user.email;
    const result = await rotateDeveloperKey({ accountEmail, keyId: request.params.id });
    if (!result) return keyNotFound(reply);

    const { key, record, previousHash } = result;
    auditKeyChange(accountEmail, 'developer_key.rotate', record);
    await invalidateChangedKey(previousHash, request.log);
    return reply.header('Cache-Control', 'no-store').send({ key, ...publicKeyMetadata(record) });
  });

  fastify.delete('/v1/developer/keys/:id', {
    schema: {
      params: idParams,
      response: { 204: { type: 'null' }, 400: errorResponse, ...commonErrors },
    },
  }, async (request, reply) => {
    const accountEmail = request.user.email;
    const record = await revokeDeveloperKey({ accountEmail, keyId: request.params.id });
    if (!record) return keyNotFound(reply);

    auditKeyChange(accountEmail, 'developer_key.revoke', record);
    await invalidateChangedKey(record.hash, request.log);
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
