import { randomUUID } from 'node:crypto';
import Ajv from 'ajv';
import { config } from '../config.js';
import { isDeveloperApiEnabled } from '../developer/runtimeFlags.js';
import { apiKeyAuth } from '../developer/apiKeyAuth.js';
import { ERRORS, openaiError } from '../developer/errors.js';
import { checkKeyRate, setRateHeaders } from '../developer/keyRateLimit.js';
import { ACCOUNT_LIMITS, KEY_REQUESTS_PER_MINUTE } from '../developer/limits.js';
import { readDeveloperHourlyLimits } from '../developer/hourlyLimits.js';
import { DEVELOPER_MODELS, resolveDeveloperModel } from '../developer/models.js';
import { createOpenAiSseStream } from '../developer/openaiSse.js';
import {
  chatRequestToGateway, embeddingsRequestToGateway, gatewayResultToChatCompletion, gatewayResultToEmbeddings,
} from '../developer/translate.js';
import { authorizeGatewayCapability, GATEWAY_CAPABILITY_PROFILES } from '../gateway/capabilityPolicy.js';
import { executeFastRequest } from '../gateway/fast/executeFastRequest.js';
import { redactDeveloperKey } from '../logging/requestSerializer.js';
import { getRedis } from '../redis/client.js';
import { keysFor } from '../redis/gatewayReservation.js';
import { getSharedAccountQuota, sharedAccountQuotaKey } from '../gateway/sharedAccountQuota.js';
import { chatSchema, embeddingsSchema, modelsSchema } from './developerApiSchemas.js';

const PRODUCT = 'api';
const CHAT_BODY_LIMIT = 20 * 1024 * 1024;
const QUOTA_HEADER_TIMEOUT_MS = 75;
const quotaHeaderSnapshot = Symbol('quotaHeaderSnapshot');
const hourlyLimits = Symbol('hourlyLimits');
const sharedHourlyLimits = Symbol('sharedHourlyLimits');
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const CONTEXT_DENIALS = new Set(['input_too_large', 'history_too_long', 'attachment_not_allowed']);
const MODEL_CREATED = 1796688000; // 2026-12-08, the version 1 model catalog date.
const VALID_ALIASES = Object.keys(DEVELOPER_MODELS);
const ERROR_DETAILS = {
  notFound: { message: 'This API route is unavailable.', type: 'invalid_request_error' },
  scopeDenied: { message: 'This API key cannot use the requested capability.', type: 'permission_error', code: 'permission_denied' },
  conflict: { message: 'This idempotency key was already used.', type: 'invalid_request_error', code: 'idempotency_conflict' },
  outcomeUnknown: { message: 'The provider may have processed this request. Do not submit it again blindly.', type: 'api_error', code: 'outcome_unknown' },
};

function allowsScope(request, scope) {
  return Array.isArray(request.developer.scopes) && request.developer.scopes.includes(scope);
}

function setTokenHeaders(reply, { limit, remaining, resetSeconds }) {
  reply.header('x-ratelimit-limit-tokens', String(limit));
  reply.header('x-ratelimit-remaining-tokens', String(remaining));
  reply.header('x-ratelimit-reset-tokens', String(resetSeconds) + 's');
}

async function readAccountQuota(request) {
  const user = request.user;
  const limit = request[hourlyLimits]?.tokens;
  if (!user || !limit || request.raw.destroyed && !request.raw.complete) return;
  let timer;
  try {
    const redis = getRedis();
    if (redis.status !== 'ready') return;
    const shared = request[sharedHourlyLimits]?.mode === 'enforce';
    const { quota } = shared ? { quota: sharedAccountQuotaKey(user.email) } : keysFor({
      accountEmail: user.email, installationId: user.installationId, product: PRODUCT, reservationId: 'rate-headers',
    });
    const results = await Promise.race([
      redis.multi().get(quota).pttl(quota).exec(),
      new Promise(resolve => { timer = setTimeout(resolve, QUOTA_HEADER_TIMEOUT_MS); }),
    ]);
    if (!results) return;
    const [[readError, value], [ttlError, ttl]] = results;
    if (readError || ttlError) return;
    const quotaPattern = shared ? /^\d+,\d+,(\d+)$/ : /^\d+,(\d+)$/;
    const count = value === null ? 0 : Number(quotaPattern.exec(value)?.[1]);
    if (!Number.isSafeInteger(count)) return;
    return { limit, remaining: Math.max(0, limit - count), resetSeconds: Math.ceil(Math.max(0, ttl) / 1000) };
  } catch {
    // The snapshot is advisory. Admission is authoritative even if Redis cannot answer this read.
  } finally {
    clearTimeout(timer);
  }
}

async function addAccountQuotaHeaders(request, reply, signal) {
  const snapshot = await (request[quotaHeaderSnapshot] ??= readAccountQuota(request));
  if (snapshot && !signal?.aborted) setTokenHeaders(reply, snapshot);
}

async function applyKeyRate(request, reply) {
  const rate = await checkKeyRate(request.developer.keyId, { log: request.log });
  setRateHeaders(reply, rate);
  if (rate.unavailable) {
    reply.header('Cache-Control', 'no-store');
    openaiError(reply, 503, ERRORS.serviceUnavailable());
    return false;
  }
  if (!rate.allowed) openaiError(reply, 429, ERRORS.rateLimitExceeded());
  return rate.allowed;
}

function validationParam(request) {
  const first = request.validationError.validation?.[0];
  const field = first?.instancePath?.split('/')[1] || first?.params?.missingProperty;
  const properties = request.routeOptions.schema?.body?.properties;
  return field && properties && Object.hasOwn(properties, field) ? field : null;
}

function idempotencyKey(request) {
  const supplied = request.headers['idempotency-key'];
  if (typeof supplied === 'string' && IDEMPOTENCY_KEY.test(supplied) && redactDeveloperKey(supplied) === supplied) return supplied;
  return supplied === undefined ? randomUUID() : null;
}

function admitRequest(request, reply, kind) {
  const body = request.body;
  const streaming = kind === 'chat' && body.stream === true;
  const modelKind = kind === 'chat' && !streaming ? 'generate' : kind;
  const { model: alias } = body;
  const resolved = resolveDeveloperModel(alias, modelKind);
  if (!resolved) {
    const aliases = VALID_ALIASES.filter(model => resolveDeveloperModel(model, modelKind));
    openaiError(reply, 404, ERRORS.modelNotFound('Valid models for this endpoint: ' + aliases.join(', ') + '.'));
    return null;
  }
  const translated = kind === 'chat' ? chatRequestToGateway(body, { model: alias }) : embeddingsRequestToGateway(body);
  if (translated.error) {
    const { status, message, param } = translated.error;
    openaiError(reply, status, ERRORS.invalidRequest(message, param));
    return null;
  }
  return { ...resolved, alias, streaming, translated };
}

function authorizeRequest(request, reply, kind, admitted, profiles, callerKey) {
  const { operation, gatewayModel, translated } = admitted;
  const input = { operation, model: gatewayModel, input: translated.input };
  const policy = authorizeGatewayCapability({ ...input, product: PRODUCT }, profiles);
  const scopeAllowed = allowsScope(request, kind);
  if (!policy.allowed || !scopeAllowed) {
    if (scopeAllowed && CONTEXT_DENIALS.has(policy.reason)) {
      openaiError(reply, 400, ERRORS.invalidRequest('The input exceeds the model limits.', kind === 'chat' ? 'messages' : 'input'));
    } else {
      openaiError(reply, 403, ERROR_DETAILS.scopeDenied);
    }
    return null;
  }
  const { maxOutputTokens } = translated;
  const profile = Object.freeze({
    ...policy.profile,
    limits: Object.freeze({
      ...policy.profile.limits,
      requests: request[hourlyLimits].requests,
      tokens: request[hourlyLimits].tokens,
    }),
    ...(maxOutputTokens !== undefined && { maxOutputTokens: Math.min(policy.profile.maxOutputTokens, maxOutputTokens) }),
  });
  const { email, installationId, apiKeyId } = request.user;
  return {
    input,
    profile,
    admission: {
      accountEmail: email, installationId, product: PRODUCT, operation, apiKeyId,
      idempotencyKey: callerKey,
      payload: {
        model: gatewayModel, input: translated.input,
        ...(maxOutputTokens !== undefined && { maxOutputTokens: profile.maxOutputTokens }),
      },
    },
  };
}

function resultError(result) {
  switch (result.status) {
    case 'denied': return result.reason === 'hour_changed'
      ? { status: 503, error: ERRORS.serviceUnavailable() }
      : { status: 429, error: ERRORS.rateLimitExceeded() };
    case 'failed': return { status: 502, error: ERRORS.upstreamError() };
    case 'unresolved': return { status: 409, error: ERROR_DETAILS.outcomeUnknown };
    case 'replayed':
    case 'conflict': return { status: 409, error: ERROR_DETAILS.conflict };
    default: return { status: 503, error: ERRORS.serviceUnavailable() };
  }
}

function serializeResult(reply, result, kind, output) {
  if (result.status === 'succeeded') {
    return kind === 'chat' ? gatewayResultToChatCompletion(result, output) : gatewayResultToEmbeddings(result, output);
  }
  const { status, error } = resultError(result);
  if (status === 429) reply.header('Retry-After', '60');
  if (result.status === 'unresolved') {
    reply.header('x-should-retry', 'false');
    if (result.requestId) reply.header('X-Request-Id', result.requestId);
  }
  if (result.reason === 'hour_changed') reply.header('Retry-After', '1');
  return openaiError(reply, status, error);
}

function streamExecution({ createDispatch, limits, retry, ...prepared }, sse) {
  return {
    ...prepared,
    dispatch: createDispatch(sse),
    ...(retry && { retry: async details => {
      if (sse.started) return null;
      const next = await retry(details);
      return next && { credentialId: next.credentialId, dispatch: next.createDispatch(sse),
        ...(next.credentialExcludeIds?.length && { credentialExcludeIds: next.credentialExcludeIds }) };
    } }),
  };
}

function registerInference(fastify, kind, { profiles, prepare, prepareStream, prepareEmbed, generationAdmissionProblem }) {
  const chat = kind === 'chat';
  fastify.post(chat ? '/chat/completions' : '/embeddings', {
    ...(chat && { bodyLimit: CHAT_BODY_LIMIT }),
    schema: chat ? chatSchema : embeddingsSchema,
    attachValidation: true,
  }, async (request, reply) => {
    if (request.validationError) return openaiError(reply, 400, ERRORS.invalidRequest(undefined, validationParam(request)));
    const admitted = admitRequest(request, reply, kind);
    if (!admitted) return reply;
    const callerKey = idempotencyKey(request);
    if (callerKey === null) {
      return openaiError(reply, 400, { ...ERRORS.invalidRequest('Idempotency-Key is invalid.', 'Idempotency-Key'),
        code: 'invalid_idempotency_key' });
    }
    const generationProblem = await generationAdmissionProblem?.();
    if (generationProblem) {
      return openaiError(reply, 503, {
        ...ERRORS.serviceUnavailable(), message: generationProblem.error, code: generationProblem.code.toLowerCase(),
      });
    }
    if (!await applyKeyRate(request, reply)) return reply;
    const authorized = authorizeRequest(request, reply, kind, admitted, profiles, callerKey);
    if (!authorized) return reply;

    const { alias: model, streaming } = admitted;
    const prepareRequest = streaming ? prepareStream : chat ? prepare : prepareEmbed;
    if (typeof prepareRequest !== 'function') return openaiError(reply, 503, ERRORS.serviceUnavailable());
    const { input, profile, admission } = authorized;
    const created = Math.floor(Date.now() / 1000);
    const controller = new AbortController();
    const onClose = () => { if (!reply.raw.writableFinished) controller.abort(); };
    reply.raw.once('close', onClose);
    if (reply.raw.destroyed) onClose();

    let sse;
    try {
      if (controller.signal.aborted) return reply;
      const prepared = await prepareRequest({ user: request.user, profile, input, signal: controller.signal });
      if (controller.signal.aborted) return reply;
      if (!prepared) return openaiError(reply, 503, ERRORS.serviceUnavailable());
      if (streaming) {
        sse = createOpenAiSseStream({
          reply, signal: controller.signal, limits: prepared.limits, model, created,
          includeUsage: request.body.stream_options?.include_usage === true,
          beforeStart: signal => addAccountQuotaHeaders(request, reply, signal),
        });
      }
      const result = await executeFastRequest({
        ...(sse ? streamExecution(prepared, sse) : prepared), signal: controller.signal, request: admission,
        ...(request[sharedHourlyLimits] && { reservation: {
          ...prepared.reservation, sharedAccountQuota: request[sharedHourlyLimits],
        } }),
      });
      if (sse?.started) {
        if (result.status === 'succeeded') return await sse.finish('completed', { usage: result.usage, finishReason: result.finishReason });
        return await sse.finish('error', resultError(result).error);
      }
      sse?.destroy();
      if (!controller.signal.aborted) return serializeResult(reply, result, kind, { model, created });
    } catch {
      if (sse?.started) return await sse.finish('error', ERRORS.serviceUnavailable());
      sse?.destroy();
      if (!controller.signal.aborted) return openaiError(reply, 503, ERRORS.serviceUnavailable());
    } finally {
      reply.raw.removeListener('close', onClose);
    }
    return reply;
  });
}

export async function developerApiRoutes(fastify, { gateway = {}, lookupKey, isReady, generationAdmissionProblem } = {}) {
  const { profiles = GATEWAY_CAPABILITY_PROFILES } = gateway;
  const validator = new Ajv();
  // Keep request types intact. Coercion can otherwise admit token arrays as text embeddings.
  fastify.setValidatorCompiler(({ schema }) => validator.compile(schema));
  fastify.setErrorHandler((error, request, reply) => {
    const invalid = typeof error.code === 'string' && error.code.startsWith('FST_ERR_CTP_');
    if (invalid && error.statusCode >= 400 && error.statusCode < 500) {
      return openaiError(reply, error.statusCode, ERRORS.invalidRequest());
    }
    request.log.error('Developer API request failed');
    return openaiError(reply, 503, ERRORS.serviceUnavailable());
  });

  fastify.addHook('onRequest', async (request, reply) => {
    setRateHeaders(reply, {
      allowed: true, limit: KEY_REQUESTS_PER_MINUTE, remaining: 0,
      resetSeconds: Math.ceil((60_000 - Date.now() % 60_000) / 1000),
    });
    setTokenHeaders(reply, { limit: ACCOUNT_LIMITS.tokens, remaining: 0, resetSeconds: 0 });
    if (!config.developerApiEnabled) return openaiError(reply, 404, ERROR_DETAILS.notFound);
    if (isReady && !isReady()) {
      reply.header('Retry-After', '5').header('Cache-Control', 'no-store');
      return openaiError(reply, 503, ERRORS.serviceUnavailable());
    }
    if (!await isDeveloperApiEnabled()) return openaiError(reply, 404, ERROR_DETAILS.notFound);
    const shared = await getSharedAccountQuota();
    request[sharedHourlyLimits] = shared;
    request[hourlyLimits] = shared?.mode === 'enforce' ? shared : await readDeveloperHourlyLimits();
    const limit = request[hourlyLimits].tokens;
    if (limit > 0) {
      setTokenHeaders(reply, { limit, remaining: 0, resetSeconds: 0 });
    } else {
      reply.removeHeader('x-ratelimit-limit-tokens');
      reply.removeHeader('x-ratelimit-remaining-tokens');
      reply.removeHeader('x-ratelimit-reset-tokens');
    }
  });
  fastify.addHook('preHandler', async (request, reply) => apiKeyAuth(request, reply, { lookup: lookupKey }));
  fastify.addHook('onSend', async (request, reply, payload) => {
    await addAccountQuotaHeaders(request, reply);
    return payload;
  });

  fastify.get('/models', { schema: modelsSchema, exposeHeadRoute: false }, async (request, reply) => {
    if (!await applyKeyRate(request, reply)) return reply;
    const data = Object.entries(DEVELOPER_MODELS)
      .filter(([, { operations }]) => Object.keys(operations).some(scope => allowsScope(request, scope)))
      .map(([id]) => ({ id, object: 'model', created: MODEL_CREATED, owned_by: 'aimagic' }));
    return { object: 'list', data };
  });
  const options = { ...gateway, profiles, generationAdmissionProblem };
  registerInference(fastify, 'chat', options);
  registerInference(fastify, 'embeddings', options);
}
