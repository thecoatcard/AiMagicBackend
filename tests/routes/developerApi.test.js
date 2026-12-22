import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { PassThrough } from 'node:stream';
import Redis from 'ioredis';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { generateApiKey, hashApiKey } from '../../src/developer/apiKeys.js';
import { ACCOUNT_LIMITS } from '../../src/developer/limits.js';
import { buildServer } from '../../src/server.js';
import { GATEWAY_CAPABILITY_PROFILES } from '../../src/gateway/capabilityPolicy.js';
import { flushFastFinishes } from '../../src/gateway/fast/executeFastRequest.js';
import { PERSIST_STREAM } from '../../src/gateway/fast/fastStore.js';
import { createKeyRing, keyRing } from '../../src/gateway/fast/keyRing.js';
import { batchEmbedContents, generateContent, streamGenerateContent } from '../../src/services/gemini.js';
import { keysFor } from '../../src/redis/gatewayReservation.js';
import { clearSystemConfigCache } from '../../src/redis/systemConfig.js';

const mocks = vi.hoisted(() => ({
  admit: vi.fn(), finish: vi.fn(), ring: {
    lease: vi.fn(), material: vi.fn(), release: vi.fn(), select: vi.fn(),
    selectCached: vi.fn(), cachedMaterial: vi.fn(), blockApi: vi.fn(), drop: vi.fn(),
  },
  redis: null, mongoDb: null, quotaRedis: null, systemConfig: {}, apiRouting: null, routingRead: vi.fn(async () => ({})),
  quarantineKey: vi.fn(), rateCheck: vi.fn(),
}));
vi.mock('../../src/db/client.js', async original => {
  const actual = await original();
  return { ...actual, getDb: () => mocks.mongoDb ?? actual.getDb() };
});
vi.mock('../../src/redis/client.js', async original => ({
  ...await original(), getRedis: () => mocks.quotaRedis ?? mocks.redis ?? {
    status: 'end', hget: async (_hash, field) => mocks.systemConfig[field] ?? null,
    hmget: async (_hash, ...fields) => fields.map(field => mocks.systemConfig[field] ?? null),
  },
}));
vi.mock('../../src/gateway/fast/fastStore.js', async original => {
  const actual = await original();
  return {
    ...actual,
    fastAdmit: args => mocks.redis ? actual.fastAdmit(args) : mocks.admit(args),
    fastFinish: args => mocks.redis ? actual.fastFinish(args) : mocks.finish(args),
  };
});
vi.mock('../../src/gateway/fast/keyRing.js', async original => ({ ...await original(), keyRing: mocks.ring }));
vi.mock('../../src/gateway/modelRouting.js', async original => {
  const actual = await original();
  const routing = () => mocks.apiRouting ??= actual.createRoutingStore({ collection: async () => ({ findOne: mocks.routingRead }) });
  return { ...actual, getApiAssignedModel: (...args) => routing().getApiAssignedModel(...args),
    getApiTextRouting: (...args) => routing().getApiTextRouting(...args) };
});
vi.mock('../../src/db/credentials.js', async original => ({
  ...await original(), quarantineCredential: mocks.quarantineKey,
}));
vi.mock('../../src/services/gemini.js', async original => ({
  ...await original(), batchEmbedContents: vi.fn(), generateContent: vi.fn(), streamGenerateContent: vi.fn(),
}));
vi.mock('../../src/developer/keyRateLimit.js', async original => {
  const actual = await original();
  return { ...actual, checkKeyRate: (...args) => mocks.redis ? actual.checkKeyRate(...args) : mocks.rateCheck(...args) };
});

const prefix = '/api/v1';
const model = 'aimagic-fast';
const embeddingModel = 'aimagic-embed';
const chat = { model, messages: [{ role: 'user', content: 'Hello' }] };
const openAiTag = 'OpenAI-compatible';
const credentialId = 'e9d2ac2c-3ec7-432f-b87b-617779d9d4ac';
const requestId = 'fbdec882-d4ac-4ebd-9f3c-092f440cc7b0';
const upstreamDetail = 'fixture-private-upstream-material';
const usage = { source: 'observed', inputTokens: 10, outputTokens: 3, totalTokens: 13 };
const publicUsage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
const limits = { maxEvents: 16, maxEventBytes: 512, maxStreamBytes: 4096, drainTimeoutMs: 500 };
const originalConfig = { flag: config.developerApiEnabled, pepper: config.developerKeyPepper };
const keys = new Map();
const lookupKey = vi.fn(async hash => keys.get(hash));
const gateway = {
  prepare: vi.fn(async ({ profile }) => ({
    ...prepared(profile), dispatch: async () => ({ status: 'SUCCEEDED', value: 'Hello!', usage }),
  })),
  prepareStream: vi.fn(async ({ profile }) => ({
    ...prepared(profile), limits,
    createDispatch: sink => async () => {
      await sink.start(requestId, upstreamDetail);
      await sink.delta('Hel');
      await sink.delta('lo!');
      return { status: 'SUCCEEDED', usage };
    },
  })),
  prepareEmbed: vi.fn(async ({ profile, input }) => ({
    ...prepared(profile),
    dispatch: async () => ({
      status: 'SUCCEEDED', value: { embeddings: input.input.texts.map((_, index) => [index, index + 1]) }, usage,
    }),
  })),
};

function useRing(ring) {
  for (const name of Object.keys(keyRing)) keyRing[name].mockImplementation(ring[name]);
}

function prepared(profile) {
  return {
    credentialId,
    reservation: { limits: profile.limits, units: { requests: 1, tokens: 5, concurrent: 1 },
      quotaTtlSeconds: profile.quotaTtlSeconds, leaseTtlSeconds: profile.leaseTtlSeconds },
    maxProviderMs: profile.maxProviderMs,
  };
}

function keyFor(scopes, accountEmail = randomUUID() + '@test.invalid', options = {}) {
  const key = generateApiKey();
  const keyId = randomUUID();
  keys.set(hashApiKey(key), {
    keyId, accountEmail, scopes, revoked: false,
    account: { plan: 'premium', role: 'user', status: 'active', developerApiAccess: true, premiumExpiresAt: null },
    ...options,
  });
  return { key, keyId, accountEmail, installationId: 'api-' + createHash('sha256').update(accountEmail).digest('hex').slice(0, 32) };
}

function inject(app, path, key, payload, headers = {}) {
  return app.inject({
    method: payload === undefined ? 'GET' : 'POST',
    url: prefix + path,
    ...(payload !== undefined && { payload }),
    headers: { ...(key && { authorization: 'Bearer ' + key }), ...headers },
  });
}

function checkRateHeaders(headers) {
  for (const counter of ['requests', 'tokens']) {
    expect(headers['x-ratelimit-limit-' + counter]).toMatch(/^\d+$/);
    expect(headers['x-ratelimit-remaining-' + counter]).toMatch(/^\d+$/);
    expect(headers['x-ratelimit-reset-' + counter]).toMatch(/^\d+s$/);
  }
}

function connect(address, key, payload) {
  const body = JSON.stringify(payload);
  const client = httpRequest(address + prefix + '/chat/completions', {
    agent: false, method: 'POST', signal: AbortSignal.timeout(5000), headers: {
      authorization: 'Bearer ' + key, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
    },
  });
  const responded = once(client, 'response').then(([response]) => response);
  responded.catch(() => {});
  client.end(body);
  return { client, responded };
}

function events(text) {
  return text.trimEnd().split('\n\n').map(block => {
    expect(block).toMatch(/^data: /);
    const data = block.slice(6);
    return data === '[DONE]' ? data : JSON.parse(data);
  });
}

function admit() {
  return { status: 'created', requestId, lease: { leaseToken: 'test-lease' }, createdMs: Date.now() };
}

let app;
let all;
let ready = true;
const routeSchemas = new Map();

beforeAll(async () => {
  config.developerApiEnabled = true;
  config.developerKeyPepper = 'local-test-pepper-at-least-32-characters';
  app = buildServer({ developerApi: { gateway, lookupKey }, isReady: () => ready });
  app.addHook('onRoute', route => {
    if (route.schema?.tags?.includes(openAiTag)) routeSchemas.set(route.url, route.schema);
  });
  await app.ready();
});

beforeEach(() => {
  clearSystemConfigCache();
  mocks.systemConfig = {};
  // Reset the real store instance between independent fixtures, rather than
  // accidentally satisfying the held-cold-read test from another test's cache.
  mocks.apiRouting = null;
  mocks.routingRead.mockReset().mockResolvedValue({});
  mocks.quarantineKey.mockReset();
  ready = true;
  config.developerApiEnabled = true;
  lookupKey.mockClear();
  all = keyFor(['chat', 'embeddings']);
  Object.values(gateway).forEach(prepare => prepare.mockClear());
  mocks.admit.mockReset().mockImplementation(admit);
  mocks.finish.mockClear();
  mocks.rateCheck.mockReset().mockResolvedValue({ allowed: true, limit: 60, remaining: 59, resetSeconds: 30 });
  keyRing.select.mockReset();
  keyRing.lease.mockReset().mockReturnValue('local-lease');
  keyRing.material.mockReset().mockResolvedValue(upstreamDetail);
  keyRing.release.mockReset();
  keyRing.selectCached.mockReset();
  keyRing.cachedMaterial.mockReset().mockReturnValue(upstreamDetail);
  keyRing.blockApi.mockReset();
  keyRing.drop.mockReset();
});

afterAll(async () => {
  await app?.close();
  config.developerApiEnabled = originalConfig.flag;
  config.developerKeyPepper = originalConfig.pepper;
});

describe('Developer API inference routes', () => {
  it('blocks new completion and embedding work but keeps model listing available', async () => {
    mocks.systemConfig.generation_enabled = '0';
    for (const [path, payload] of [
      ['/chat/completions', chat], ['/chat/completions', { ...chat, stream: true }],
      ['/embeddings', { model: embeddingModel, input: 'fixture' }],
    ]) {
      const res = await inject(app, path, all.key, payload);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ error: { code: 'generation_disabled' } });
    }
    expect(gateway.prepare).not.toHaveBeenCalled();
    expect(gateway.prepareStream).not.toHaveBeenCalled();
    expect(gateway.prepareEmbed).not.toHaveBeenCalled();
    expect(mocks.admit).not.toHaveBeenCalled();
    expect((await inject(app, '/models', all.key)).statusCode).toBe(200);
  });

  it('uses owner limits in admission and omits headers for a disabled token cap', async () => {
    mocks.systemConfig = {
      developer_api_hourly_requests: '250',
      developer_api_hourly_tokens: '20000',
      developer_api_hourly_tokens_enabled: '0',
    };
    const response = await inject(app, '/chat/completions', all.key, chat);
    expect(response.statusCode).toBe(200);
    expect(mocks.admit.mock.calls[0][0].reservation.limits).toEqual({ requests: 250, tokens: 0, concurrent: 4 });
    expect(response.headers['x-ratelimit-limit-tokens']).toBeUndefined();
    expect(response.headers['x-ratelimit-limit-requests']).toBe('60');

    mocks.systemConfig.developer_api_hourly_tokens_enabled = '1';
    mocks.systemConfig.developer_api_hourly_requests_enabled = '0';
    clearSystemConfigCache();
    const next = await inject(app, '/chat/completions', all.key, chat);
    expect(next.statusCode).toBe(200);
    expect(mocks.admit.mock.calls[1][0].reservation.limits).toEqual({ requests: 0, tokens: 20000, concurrent: 4 });
    expect(next.headers['x-ratelimit-limit-tokens']).toBe('20000');
  });

  it('uses API key auth, public aliases, the narrowed immutable profile and account admission', async () => {
    const response = await inject(app, '/chat/completions', all.key, { ...chat, max_completion_tokens: 17 },
      { 'idempotency-key': 'caller-key_1' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: 'chatcmpl-' + requestId, object: 'chat.completion', created: expect.any(Number), model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' }], usage: publicUsage,
    });
    checkRateHeaders(response.headers);
    expect(gateway.prepare.mock.calls[0][0].profile).toMatchObject({ maxOutputTokens: 17 });
    expect(Object.isFrozen(gateway.prepare.mock.calls[0][0].profile)).toBe(true);
    expect(GATEWAY_CAPABILITY_PROFILES.api.api_generate.maxOutputTokens).toBeGreaterThan(17);
    expect(mocks.admit.mock.calls[0][0].request).toMatchObject({
      product: 'api', operation: 'api_generate', apiKeyId: all.keyId, idempotencyKey: 'caller-key_1',
      accountEmail: all.accountEmail, installationId: all.installationId,
      payload: { model: 'text_fast', input: { text: 'Hello' }, maxOutputTokens: 17 },
    });
  });

  it('preserves the usage-status marker through chat and embedding JSON serialization', async () => {
    gateway.prepare.mockImplementationOnce(async ({ profile }) => ({
      ...prepared(profile), dispatch: async () => ({ status: 'SUCCEEDED', value: 'No usage receipt' }),
    }));
    gateway.prepareEmbed.mockImplementationOnce(async ({ profile }) => ({
      ...prepared(profile), dispatch: async () => ({ status: 'SUCCEEDED', value: { embeddings: [[1, 0]] } }),
    }));
    const reply = await inject(app, '/chat/completions', all.key, chat);
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toMatchObject({
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, aimagic_usage_status: 'unavailable',
    });
    const embedding = await inject(app, '/embeddings', all.key, { model: 'aimagic-embed', input: 'example' });
    expect(embedding.statusCode).toBe(200);
    expect(embedding.json()).toMatchObject({
      usage: { prompt_tokens: 0, total_tokens: 0 }, aimagic_usage_status: 'unavailable',
    });
  });

  it('only creates an idempotency key when the client omitted it', async () => {
    const response = await inject(app, '/chat/completions', all.key, chat);
    expect(response.statusCode).toBe(200);
    expect(mocks.admit.mock.lastCall[0].request.idempotencyKey).toMatch(/^[\da-f-]{36}$/);

    for (const id of ['invalid key', all.key]) {
      const rejected = await inject(app, '/chat/completions', all.key, chat, { 'idempotency-key': id });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().error.code).toBe('invalid_idempotency_key');
      expect(rejected.body).not.toContain(id);
    }
    expect(mocks.admit).toHaveBeenCalledTimes(1);
  });

  it('returns 404 for an unknown alias without reflecting it', async () => {
    const response = await inject(app, '/chat/completions', all.key, { ...chat, model: upstreamDetail });
    expect(response.statusCode).toBe(404);
    expect(response.json().error).toMatchObject({ code: 'model_not_found', param: 'model' });
    expect(response.json().error.message).toContain(model);
    expect(response.body).not.toContain(upstreamDetail);
    expect(mocks.admit).not.toHaveBeenCalled();
    checkRateHeaders(response.headers);
  });

  it('returns a sanitized 503 when the per-key Redis counter is unavailable', async () => {
    mocks.rateCheck.mockResolvedValueOnce({
      allowed: false, unavailable: true, limit: 60, remaining: 0, resetSeconds: 17,
    });
    const response = await inject(app, '/chat/completions', all.key, chat);
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('17');
    expect(response.json()).toEqual({ error: {
      message: 'The API is temporarily unavailable.', type: 'api_error', code: 'service_unavailable', param: null,
    } });
    expect(mocks.admit).not.toHaveBeenCalled();
    expect(gateway.prepare).not.toHaveBeenCalled();
    expect(response.body).not.toContain(all.key);
  });

  it('translates raw validation, body parsing, authentication and context errors safely', async () => {
    const badAuth = await inject(app, '/models', 'eyJ.fixture.jwt');
    expect(badAuth.statusCode).toBe(401);
    expect(badAuth.json().error.code).toBe('invalid_api_key');
    checkRateHeaders(badAuth.headers);
    const badJson = await inject(app, '/chat/completions', all.key, '{"' + upstreamDetail,
      { 'content-type': 'application/json' });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.body).not.toContain(upstreamDetail);
    checkRateHeaders(badJson.headers);
    const oversized = await inject(app, '/chat/completions', all.key, {
      ...chat, messages: [{ role: 'user', content: 'x'.repeat(48 * 1024 + 1) }],
    });
    expect(oversized.statusCode).toBe(400);
    expect(oversized.json().error.param).toBe('messages');
    for (const input of [[123], [0, 1], [[1, 2]], ['good', 1]]) {
      const response = await inject(app, '/embeddings', all.key, { model: embeddingModel, input });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.param).toBe('input');
    }
    expect(mocks.admit).not.toHaveBeenCalled();
  });

  it('lists only allowed aliases and denies inference outside the key scope', async () => {
    const { key } = keyFor(['embeddings']);
    const response = await inject(app, '/models', key);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      object: 'list', data: [{ id: embeddingModel, object: 'model', created: expect.any(Number), owned_by: 'aimagic' }],
    });
    checkRateHeaders(response.headers);
    expect((await inject(app, '/chat/completions', key, chat)).statusCode).toBe(403);
    expect(mocks.admit).not.toHaveBeenCalled();
  });

  it('returns ordered vectors with normalized usage', async () => {
    const response = await inject(app, '/embeddings', all.key, { model: embeddingModel, input: ['first', 'second'] });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      object: 'list', model: embeddingModel, data: [
        { object: 'embedding', index: 0, embedding: [0, 1] }, { object: 'embedding', index: 1, embedding: [1, 2] },
      ], usage: { prompt_tokens: 10, total_tokens: 13 },
    });
    checkRateHeaders(response.headers);
  });

  it('reports truncated JSON output as length rather than a natural stop', async () => {
    gateway.prepare.mockResolvedValueOnce({ ...prepared(GATEWAY_CAPABILITY_PROFILES.api.api_generate),
      dispatch: async () => ({ status: 'SUCCEEDED', value: 'partial', finishReason: 'MAX_TOKENS' }),
    });
    const response = await inject(app, '/chat/completions', all.key, chat);
    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0]).toMatchObject({ finish_reason: 'length', message: { content: 'partial' } });
  });

  it('reports an uncertain provider outcome without inviting an SDK retry', async () => {
    const dispatch = vi.fn(async () => { throw new Error(upstreamDetail); });
    gateway.prepare.mockResolvedValueOnce({ ...prepared(GATEWAY_CAPABILITY_PROFILES.api.api_generate), dispatch });
    const outcome = await inject(app, '/chat/completions', all.key, chat);
    expect(outcome.statusCode).toBe(409);
    expect(outcome.headers['x-should-retry']).toBe('false');
    expect(outcome.headers['x-request-id']).toBe(requestId);
    expect(outcome.json().error.code).toBe('outcome_unknown');
    expect(outcome.body).not.toContain(upstreamDetail);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('maps quota denial, replays, conflicts and upstream errors to public errors', async () => {
    mocks.admit.mockResolvedValueOnce({ status: 'denied', reason: upstreamDetail })
      .mockResolvedValueOnce({ status: 'replayed', requestId })
      .mockResolvedValueOnce({ status: 'conflict', requestId });
    const quota = await inject(app, '/chat/completions', all.key, chat);
    expect(quota.statusCode).toBe(429);
    expect(quota.headers['retry-after']).toBe('60');
    expect(quota.json().error.code).toBe('rate_limit_exceeded');
    checkRateHeaders(quota.headers);
    for (const code of ['replayed', 'conflict']) {
      const response = await inject(app, '/chat/completions', all.key, chat);
      expect(response.statusCode, code).toBe(409);
      expect(response.json().error.code).toBe('idempotency_conflict');
    }
    gateway.prepare.mockResolvedValueOnce({
      ...prepared(GATEWAY_CAPABILITY_PROFILES.api.api_generate), dispatch: async () => ({ status: 'FAILED', message: upstreamDetail }),
    });
    const failed = await inject(app, '/chat/completions', all.key, chat);
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error.code).toBe('upstream_error');
    expect(failed.body + quota.body).not.toContain(upstreamDetail);
  });

  it('uses the global 1 MiB parser limit on embeddings and a larger parser limit on chat', async () => {
    const embeddings = { model: embeddingModel, input: 'hello' };
    const medium = await inject(app, '/embeddings', all.key, { ...embeddings, padding: 'x'.repeat(300 * 1024) });
    expect(medium.statusCode).toBe(200);
    const padding = 'x'.repeat(1024 * 1024);
    const large = await inject(app, '/embeddings', all.key, { ...embeddings, padding });
    expect(large.statusCode).toBe(413);
    expect(large.json().error.type).toBe('invalid_request_error');
    checkRateHeaders(large.headers);
    expect((await inject(app, '/chat/completions', all.key, { ...chat, padding })).statusCode).toBe(200);
  });

  it('refuses browser CORS for inference and preserves ordinary CORS', async () => {
    const origin = config.corsOrigins.find(value => value && value !== '*');
    for (const method of ['GET', 'OPTIONS']) {
      const response = await app.inject({
        method, url: prefix + '/models', headers: {
          origin, authorization: 'Bearer ' + all.key, 'access-control-request-method': 'GET',
        },
      });
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    }
    const legacy = await app.inject({
      method: 'OPTIONS', url: '/v1/ai/generate',
      headers: { origin, 'access-control-request-method': 'POST' },
    });
    expect(legacy.statusCode).toBe(204);
    expect(legacy.headers['access-control-allow-origin']).toBe(origin);
    expect(legacy.headers['access-control-allow-headers']).toContain('Idempotency-Key');
    for (const suffix of ['json', 'yaml']) {
      const docs = await app.inject({
        method: 'OPTIONS', url: prefix + '/openapi.' + suffix,
        headers: { origin: 'https://external.example', 'access-control-request-method': 'GET' },
      });
      expect(docs.statusCode).toBe(204);
      expect(docs.headers['access-control-allow-origin']).toBe('*');
    }
  });

  it('uses the same CORS policy for canonical, escaped and absolute request targets', async () => {
    const origin = config.corsOrigins.find(value => value && value !== '*');
    const address = app.server.listening ? 'http://127.0.0.1:' + app.server.address().port
      : await app.listen({ host: '127.0.0.1', port: 0 });
    async function send(method, url, headers) {
      // Unlike inject(), this sends an absolute request target on the wire verbatim.
      const client = httpRequest(address, { method, path: url, headers, agent: false, signal: AbortSignal.timeout(3000) });
      const received = once(client, 'response');
      client.end();
      const [response] = await received;
      for await (const _chunk of response) { /* Drain so the fixture closes the socket. */ }
      return response;
    }

    for (const url of ['/api/v1/m%6Fdels?fixture=1', '/%61pi/%76%31/models', 'http://local.example/%61pi/v1/models']) {
      const response = await send('GET', url, { origin });
      expect(response.statusCode).toBe(401);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      const preflight = await send('OPTIONS', url, { origin, 'access-control-request-method': 'GET' });
      expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
    }
    for (const url of ['/api/v1/openapi%2Ejson?fixture=1', 'http://local.example/%61pi/v1/openapi%2Eyaml']) {
      const response = await send('OPTIONS', url, {
        origin: 'https://external.example', 'access-control-request-method': 'GET',
      });
      expect(response.statusCode).toBe(204);
      expect(response.headers['access-control-allow-origin']).toBe('*');
      expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    }
  });

  it('returns readiness 503 only when enabled and hides every inference route when disabled', async () => {
    ready = false;
    const response = await inject(app, '/models', all.key);
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('service_unavailable');
    checkRateHeaders(response.headers);
    config.developerApiEnabled = false;
    for (const [path, payload] of [['/models'], ['/chat/completions', chat], ['/embeddings', { model: embeddingModel, input: 'hi' }]]) {
      const disabled = await inject(app, path, all.key, payload);
      expect(disabled.statusCode).toBe(404);
      checkRateHeaders(disabled.headers);
    }
    expect(lookupKey).not.toHaveBeenCalled();
  });

  it('registers tagged request and response schemas for the OpenAPI generator', () => {
    expect([...routeSchemas.keys()].sort()).toEqual([prefix + '/chat/completions', prefix + '/embeddings', prefix + '/models']);
    for (const [url, schema] of routeSchemas) {
      expect(schema.security).toEqual([{ bearerAuth: [] }]);
      expect(schema.response[200]).toBeDefined();
      expect(schema.response.default.properties.error).toBeDefined();
      if (!url.endsWith('/models')) expect(schema.body).toBeDefined();
    }
  });
});

describe('Developer API production cache reads', () => {
  it('answers 503 while the API provider ID and material caches are still hydrating', async () => {
    const listed = Promise.withResolvers();
    const material = Promise.withResolvers();
    const ring = createKeyRing({ listIds: () => listed.promise, loadMaterial: () => material.promise });
    const server = buildServer({ developerApi: { lookupKey } });
    useRing(ring);
    const warming = ring.refreshApi();
    try {
      const cold = await inject(server, '/chat/completions', all.key, chat);
      expect(cold.statusCode).toBe(503);
      listed.resolve([credentialId]);
      const notDecrypted = await inject(server, '/chat/completions', all.key, chat);
      expect(notDecrypted.statusCode).toBe(503);
      expect(generateContent).not.toHaveBeenCalled();
    } finally {
      listed.resolve([credentialId]);
      material.resolve(upstreamDetail);
      await warming;
      await server.close();
    }
  });

  it('dispatches and retries while a cold routing read and quarantine write are pending', async () => {
    const secondId = '5fe966cb-76ff-4289-835b-adee7625b888';
    const routing = Promise.withResolvers();
    const quarantine = Promise.withResolvers();
    mocks.routingRead.mockReturnValueOnce(routing.promise);
    mocks.quarantineKey.mockReturnValueOnce(quarantine.promise);
    const ring = createKeyRing({
      listIds: async () => [credentialId, secondId], loadMaterial: async id => 'test-provider-material-' + id,
    });
    await ring.refreshApi();
    useRing(ring);
    vi.mocked(generateContent).mockResolvedValueOnce({ status: 401, data: {} }).mockResolvedValueOnce({
      status: 200, data: { candidates: [{ content: { parts: [{ text: 'retried' }] }, finishReason: 'STOP' }] },
    });
    const server = buildServer({ developerApi: { lookupKey } });
    try {
      const result = await inject(server, '/chat/completions', all.key, chat);
      expect(result.statusCode).toBe(200);
      expect(result.json().choices[0].message.content).toBe('retried');
      expect(mocks.routingRead).toHaveBeenCalledOnce();
      expect(mocks.routingRead.mock.results[0].value).toBe(routing.promise);
      expect(mocks.quarantineKey).toHaveBeenCalledExactlyOnceWith(credentialId, 'KEY_INVALID', { operationId: expect.any(String) });
      expect(mocks.quarantineKey.mock.results[0].value).toBe(quarantine.promise);
      expect(generateContent).toHaveBeenCalledTimes(2);
      expect(vi.mocked(generateContent).mock.calls.map(([key]) => key)).toEqual([
        'test-provider-material-' + credentialId, 'test-provider-material-' + secondId,
      ]);
    } finally {
      routing.resolve({});
      quarantine.resolve(true);
      await server.close();
    }
  });
});

describe('Developer API streams', () => {
  it('uses length for a stream that reached the provider token ceiling', async () => {
    const prepare = gateway.prepareStream.getMockImplementation();
    gateway.prepareStream.mockImplementationOnce(async (...args) => {
      const result = await prepare(...args);
      const original = result.createDispatch;
      return { ...result, createDispatch: sink => async context => {
        const outcome = await original(sink)(context);
        return { ...outcome, finishReason: 'MAX_TOKENS' };
      } };
    });
    const result = await inject(app, '/chat/completions', all.key, { ...chat, stream: true });
    expect(result.statusCode).toBe(200);
    expect(events(result.body).find(chunk => chunk.choices?.[0]?.finish_reason)?.choices[0].finish_reason).toBe('length');
  });

  it('returns JSON after a provider deadline even when Redis stalls before SSE starts', async () => {
    const pending = Promise.withResolvers();
    const readQuota = vi.fn(() => pending.promise);
    const settledStart = Promise.withResolvers();
    mocks.quotaRedis = {
      status: 'ready',
      hget: async () => null,
      set: async () => null,
      multi() {
        return {
          incr() { return this; }, expire() { return this; }, exec: async () => [[null, 1], [null, 1]],
          get() { this.exec = readQuota; return this; }, pttl() { return this; },
        };
      },
    };
    gateway.prepareStream.mockImplementationOnce(async ({ profile }) => ({
      ...prepared(profile), limits, maxProviderMs: 120,
      createDispatch: sink => async () => {
        try {
          await sink.start(requestId, upstreamDetail);
          settledStart.resolve('wrote SSE');
          return { status: 'SUCCEEDED', usage };
        } catch (error) {
          settledStart.resolve('cancelled');
          throw error;
        }
      },
    }));
    const address = app.server.listening ? 'http://127.0.0.1:' + app.server.address().port
      : await app.listen({ host: '127.0.0.1', port: 0 });
    const { client, responded } = connect(address, all.key, { ...chat, stream: true });
    client.setTimeout(1000, () => client.destroy(new Error('No response before the test deadline')));
    try {
      const response = await responded;
      expect(response.statusCode).toBe(409);
      expect(response.headers['x-should-retry']).toBe('false');
      expect(response.headers['content-type']).toContain('application/json');
      expect(response.headers['x-ratelimit-remaining-tokens']).toBe('0');
      let body = '';
      for await (const chunk of response) body += chunk.toString();
      expect(JSON.parse(body).error.code).toBe('outcome_unknown');
      pending.resolve([[null, '7,9'], [null, 10_000]]);
      expect(await settledStart.promise).toBe('cancelled');
      expect(readQuota).toHaveBeenCalledOnce();
    } finally {
      pending.resolve([[null, '7,9'], [null, 10_000]]);
      client.destroy();
      mocks.quotaRedis = null;
    }
  });

  it.each([false, true])('writes the role, deltas, stop, optional usage (%s) and DONE last', async includeUsage => {
    const result = await inject(app, '/chat/completions', all.key, { ...chat, stream: true, stream_options: { include_usage: includeUsage } });
    expect(result.statusCode).toBe(200);
    expect(result.headers['content-type']).toBe('text/event-stream');
    checkRateHeaders(result.headers);
    expect(result.body).not.toContain(upstreamDetail);
    const chunks = events(result.body);
    expect(chunks.at(-1)).toBe('[DONE]');
    expect(chunks.length).toBe(includeUsage ? 6 : 5);
    for (const chunk of chunks.slice(0, -1)) {
      expect(chunk).toMatchObject({ id: 'chatcmpl-' + requestId, object: 'chat.completion.chunk', model, created: expect.any(Number) });
    }
    expect(chunks[0].choices).toEqual([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]);
    expect(chunks[1].choices[0].delta.content + chunks[2].choices[0].delta.content).toBe('Hello!');
    expect(chunks[3].choices).toEqual([{ index: 0, delta: {}, finish_reason: 'stop' }]);
    if (includeUsage) expect(chunks[4]).toMatchObject({ choices: [], usage: publicUsage });
  });

  it('keeps unavailable usage distinct from reported zero on the final SSE usage chunk', async () => {
    gateway.prepareStream.mockImplementationOnce(async ({ profile }) => ({
      ...prepared(profile), limits,
      createDispatch: sink => async () => {
        await sink.start(requestId, upstreamDetail);
        await sink.delta('Reply without counters');
        return { status: 'SUCCEEDED' };
      },
    }));
    const result = await inject(app, '/chat/completions', all.key, { ...chat, stream: true, stream_options: { include_usage: true } });
    const chunks = events(result.body);
    expect(chunks.at(-1)).toBe('[DONE]');
    expect(chunks.at(-2)).toMatchObject({
      choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, aimagic_usage_status: 'unavailable',
    });
  });

  it('reserves space for a sanitized error frame and DONE when an event bound is hit', async () => {
    gateway.prepareStream.mockImplementationOnce(async ({ profile }) => ({
      ...prepared(profile), limits: { ...limits, maxEvents: 4 },
      createDispatch: sink => async () => {
        await sink.start(requestId, upstreamDetail);
        await sink.delta('first');
        await sink.delta('beyond cap');
        return { status: 'SUCCEEDED', usage };
      },
    }));
    const result = await inject(app, '/chat/completions', all.key, { ...chat, stream: true });
    const chunks = events(result.body);
    expect(chunks.length).toBe(4);
    expect(chunks[2].error.type).toBe('api_error');
    expect(chunks[3]).toBe('[DONE]');
    expect(result.body).not.toContain('beyond cap');
  });

  it('aborts the provider and releases both leases after a real client disconnect', async () => {
    const address = app.server.listening ? 'http://127.0.0.1:' + app.server.address().port
      : await app.listen({ host: '127.0.0.1', port: 0 });
    const upstream = new EventTarget();
    gateway.prepareStream.mockImplementationOnce(async ({ profile }) => ({
      ...prepared(profile), limits,
      createDispatch: sink => async ({ signal }) => {
        await sink.start(requestId, upstreamDetail);
        await sink.delta('first');
        await once(signal, 'abort');
        try {
          await sink.delta('late provider data');
        } finally {
          upstream.dispatchEvent(new Event('aborted'));
        }
      },
    }));

    const seenAbort = once(upstream, 'aborted', { signal: AbortSignal.timeout(3000) });
    seenAbort.catch(() => {});
    const { client, responded } = connect(address, all.key, { ...chat, stream: true });
    try {
      const response = await responded;
      expect(response.statusCode).toBe(200);
      for await (const bytes of response) {
        if (bytes.length > 0) { response.destroy(); break; }
      }
      await seenAbort;
      await flushFastFinishes();
      expect(keyRing.release).toHaveBeenCalledExactlyOnceWith(credentialId, 'local-lease');
      expect(mocks.finish).toHaveBeenCalledWith(expect.objectContaining({
        state: 'UNRESOLVED', releaseLease: true, job: expect.objectContaining({ quota_released: true }),
      }));
    } finally {
      client.destroy();
    }
  });
});

const fixtureUrl = process.env.GATEWAY_TEST_REDIS_URL;
const fixtureMongo = process.env.GATEWAY_TEST_MONGO_URL;
describe.skipIf(!fixtureUrl || !fixtureMongo)('Developer API with real account quota and key RPM', () => {
  let mongo;
  beforeAll(async () => {
    const dbUrl = new URL(fixtureMongo);
    if (dbUrl.protocol !== 'mongodb:' || dbUrl.hostname !== '127.0.0.1' || !dbUrl.port ||
        dbUrl.username || dbUrl.password || dbUrl.search || dbUrl.hash) {
      throw new Error('Use a disposable loopback Mongo fixture with an explicit port');
    }
    mongo = await new MongoClient(fixtureMongo, { serverSelectionTimeoutMS: 3000 }).connect();
    mocks.mongoDb = mongo.db('developer_api_runtime_fixture_' + randomUUID().replaceAll('-', ''));
    const url = new URL(fixtureUrl);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/9') {
      throw new Error('Set GATEWAY_TEST_REDIS_URL to a dedicated Redis fixture on 127.0.0.1 with an explicit port and database 9');
    }
    mocks.redis = new Redis(fixtureUrl, { connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    await mocks.redis.ping();
  });

  afterAll(async () => {
    mocks.redis?.disconnect();
    mocks.redis = null;
    await mocks.mongoDb?.dropDatabase();
    mocks.mongoDb = null;
    await mongo?.close();
  });

  it('enforces independent key RPM but draws tokens from one shared account window', async () => {
    const [first, second] = [all, keyFor(['chat'], all.accountEmail)];
    const quota = keysFor({ accountEmail: first.accountEmail, installationId: first.installationId,
      product: 'api', reservationId: randomUUID() }).quota;
    const time = Date.now();
    const rateKeys = [0, 1].map(offset => 'developer:rpm:' + first.keyId + ':' + (Math.floor(time / 60_000) + offset));
    for (const key of rateKeys) await mocks.redis.set(key, 59, 'EX', 120);
    await mocks.redis.set(quota, '0,' + (ACCOUNT_LIMITS.tokens - 9), 'EX', 3500);

    try {
      const success = await inject(app, '/chat/completions', first.key, chat);
      expect(success.statusCode).toBe(200);
      expect(success.headers['x-ratelimit-remaining-requests']).toBe('0');
      expect(success.headers['x-ratelimit-limit-tokens']).toBe(String(ACCOUNT_LIMITS.tokens));
      expect(success.headers['x-ratelimit-remaining-tokens']).toBe('4');
      expect(Number.parseInt(success.headers['x-ratelimit-reset-tokens'], 10)).toBeGreaterThan(3400);

      const keyLimited = await inject(app, '/chat/completions', first.key, chat);
      expect(keyLimited.statusCode).toBe(429);
      expect(keyLimited.headers['x-ratelimit-remaining-requests']).toBe('0');

      const accountLimited = await inject(app, '/chat/completions', second.key, chat);
      expect(accountLimited.statusCode).toBe(429);
      expect(accountLimited.headers['retry-after']).toBe('60');
      expect(accountLimited.headers['x-ratelimit-remaining-requests']).toBe('59');
      expect(accountLimited.headers['x-ratelimit-remaining-tokens']).toBe('4');
      expect(await mocks.redis.get(quota)).toBe('1,' + (ACCOUNT_LIMITS.tokens - 4));
    } finally {
      await flushFastFinishes();
      await mocks.redis.del(quota, ...rateKeys);
    }
  });

  it('aborts the real streaming adapter and frees both Redis and in-process leases', async () => {
    const upstream = new PassThrough();
    const listIds = vi.fn(async product => product === 'api' ? [credentialId] : []);
    const ring = createKeyRing({ listIds, loadMaterial: async () => upstreamDetail });
    await ring.refreshApi();
    useRing(ring);
    let providerSignal;
    vi.mocked(streamGenerateContent).mockImplementationOnce(async (_key, _model, _text, _options, _timeout, { signal }) => {
      providerSignal = signal;
      upstream.write('data: {"candidates":[{"content":{"parts":[{"text":"first"}]}}]}\n\n');
      return { status: 200, bodyStream: upstream };
    });

    const scope = { accountEmail: all.accountEmail, installationId: all.installationId, product: 'api' };
    const tokenKeys = keysFor({ ...scope, reservationId: randomUUID() });
    const productionApp = buildServer({ developerApi: { lookupKey } });
    const address = await productionApp.listen({ host: '127.0.0.1', port: 0 });
    const { client, responded } = connect(address, all.key, { ...chat, stream: true, max_completion_tokens: 5 });
    try {
      const response = await responded;
      expect(response.statusCode).toBe(200);
      checkRateHeaders(response.headers);
      expect(response.headers['x-ratelimit-remaining-tokens']).toBe(String(ACCOUNT_LIMITS.tokens - 7));
      const actualId = response.headers['x-request-id'];
      let partial = '';
      await new Promise((resolve, reject) => {
        response.on('data', bytes => {
          partial += bytes.toString();
          if (partial.includes('"content":"first"')) { response.pause(); resolve(); }
        });
        response.once('error', reject);
        response.once('end', () => reject(new Error('Stream ended before the first delta')));
      });
      expect(partial).not.toContain('[DONE]');
      expect(await mocks.redis.zcard(tokenKeys.concurrent)).toBe(1);
      expect(await ring.select({ product: 'api' })).toBeNull();
      expect(listIds).toHaveBeenCalledExactlyOnceWith('api');

      const closed = once(upstream, 'close', { signal: AbortSignal.timeout(3000) });
      response.destroy();
      await closed;
      await flushFastFinishes();

      expect(providerSignal.aborted).toBe(true);
      expect(await ring.select({ product: 'api' })).toBe(credentialId);
      expect(await mocks.redis.zcard(tokenKeys.concurrent)).toBe(0);
      expect(await mocks.redis.get(tokenKeys.quota)).toBe('1,7');
      expect(await mocks.redis.hget('gateway:fast:req:' + actualId, 'state')).toBe('UNRESOLVED');
      const jobs = await mocks.redis.xrevrange(PERSIST_STREAM, '+', '-', 'COUNT', 5);
      expect(jobs.map(([, [, job]]) => JSON.parse(job))).toContainEqual(expect.objectContaining({
        request_id: actualId, state: 'UNRESOLVED', quota_released: true,
      }));
    } finally {
      client.destroy();
      upstream.destroy();
      await productionApp.close();
      await flushFastFinishes();
      await mocks.redis.del(tokenKeys.quota);
    }
  });

  it('uses the leased ring material for embeddings on the production route', async () => {
    keyRing.selectCached.mockReturnValue(credentialId);
    const vectors = [0.15, 0.25].map(value => Array.from({ length: 768 }, () => value));
    vi.mocked(batchEmbedContents).mockResolvedValueOnce({
      status: 200, data: { embeddings: vectors.map(values => ({ values })) },
    });
    const productionApp = buildServer({ developerApi: { lookupKey } });
    try {
      const response = await inject(productionApp, '/embeddings', all.key, { model: embeddingModel, input: ['first', 'second'] });
      expect(response.statusCode).toBe(200);
      expect(response.json().data.map(item => item.embedding)).toEqual(vectors);
      expect(keyRing.selectCached).toHaveBeenCalledExactlyOnceWith({ product: 'api' });
      expect(keyRing.cachedMaterial).toHaveBeenCalledExactlyOnceWith(credentialId);
      expect(keyRing.material).not.toHaveBeenCalled();
      expect(batchEmbedContents).toHaveBeenCalledOnce();
    } finally {
      await flushFastFinishes();
      await productionApp.close();
    }
  });
});
