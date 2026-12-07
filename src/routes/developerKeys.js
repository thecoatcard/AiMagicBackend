import { STATUS_CODES } from 'node:http';
import { config } from '../config.js';
import { writeAuditLog } from '../db/auditLog.js';
import {
  createDeveloperKey, listDeveloperKeys, revokeDeveloperKey, rotateDeveloperKey,
} from '../db/developerApiKeys.js';
import { getUser } from '../db/users.js';
import { canUseDeveloperApi } from '../developer/access.js';
import { invalidateKey } from '../developer/keyCache.js';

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
  return canUseDeveloperApi(await getUser(email));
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

function handleConsoleError(error, request, reply) {
  const { code, statusCode } = error;
  const invalidRequest = code === 'FST_ERR_VALIDATION' || /^FST_ERR_CTP_/.test(code);
  if (invalidRequest && statusCode >= 400 && statusCode < 500) {
    return reply.code(statusCode).send({
      error: STATUS_CODES[statusCode],
      code,
      message: 'Invalid console request',
      statusCode,
    });
  }

  request.log.error('[Developer API] Console request failed');
  return reply.code(500).send({ error: 'Developer API console request failed', code: 'INTERNAL_ERROR' });
}

export async function developerKeyRoutes(fastify) {
  fastify.setErrorHandler(handleConsoleError);
  // The inherited session hook can log an account lookup error before sending its own response.
  fastify.setChildLoggerFactory((logger, bindings, options) => logger.child(bindings, {
    ...options,
    serializers: { ...options.serializers, err: () => undefined },
  }));
  fastify.addHook('onRoute', route => {
    route.config = { ...route.config, developerApiFeature: true };
  });
  fastify.addHook('onRequest', async (_request, reply) => {
    if (!config.developerApiEnabled) {
      return reply.code(404).send({ error: 'Not Found', code: 'NOT_FOUND' });
    }
  });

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
        properties: {
          from: { type: 'string' },
          to: { type: 'string' },
          key_id: { type: 'string' },
        },
      },
      response: { 400: errorResponse, 501: errorResponse, ...commonErrors },
    },
  }, async (_request, reply) => {
    return reply.code(501).send({ error: 'Developer API usage is not available yet', code: 'NOT_IMPLEMENTED' });
  });
}
