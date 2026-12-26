import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { GATEWAY_CAPABILITY_PROFILES } from '../../src/gateway/capabilityPolicy.js';

const mockState = vi.hoisted(() => ({
  fastResult: { status: 'denied', reason: 'concurrent' },
  normalResult: { status: 'denied', requestId: 'req-123', reason: 'concurrent' },
  lastFastArgs: null,
  lastNormalArgs: null,
}));

vi.mock('../../src/gateway/fast/executeFastRequest.js', () => ({
  executeFastRequest: vi.fn(async (args) => {
    mockState.lastFastArgs = args;
    return mockState.fastResult;
  }),
}));

vi.mock('../../src/gateway/executeGatewayRequest.js', () => ({
  executeGatewayRequest: vi.fn(async (args) => {
    mockState.lastNormalArgs = args;
    return mockState.normalResult;
  }),
}));

vi.mock('../../src/gateway/sharedAccountQuota.js', () => ({
  getSharedAccountQuota: vi.fn(async () => null),
}));

vi.mock('../../src/db/admissions.js', () => ({
  findGatewayAdmissionReplay: vi.fn(async () => null),
}));

vi.mock('../../src/gateway/fast/fastStore.js', () => ({
  findFastAdmissionReplay: vi.fn(async () => null),
  findLegacyFastAdmissionReplay: vi.fn(async () => null),
}));

const { gatewayInferenceRoutes } = await import('../../src/routes/gatewayInference.js');

async function buildApp(product = 'flow', identity = null) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    request.user = {
      sessionVersion: 'v2',
      email: 'user@example.test',
      installationId: 'inst-1',
      product,
      ...(identity && { role: 'owner', accountId: identity.accountId }),
    };
    if (identity) request.headers.authorization = 'Bearer fixture-token';
  });
  const reservation = { limits: { requests: 10, tokens: 100, concurrent: 2 }, units: { requests: 1, tokens: 10, concurrent: 1 }, quotaTtlSeconds: 3600, leaseTtlSeconds: 120 };
  await app.register(gatewayInferenceRoutes, {
    ...(identity && { validateUsageIdentity: async () => identity }),
    prepare: async () => ({ reservation, createDispatch: () => async () => ({}), dispatch: async () => ({}) }),
    prepareEmbed: async () => ({ reservation, dispatch: async () => ({}) }),
    prepareSpeak: async () => ({ reservation, dispatch: async () => ({}) }),
    prepareStream: async () => ({
      reservation,
      limits: { maxEvents: 100, maxEventBytes: 4096, maxStreamBytes: 65536, drainTimeoutMs: 1000, maxUpstreamBytes: 65536, maxLineBytes: 4096 },
      createDispatch: () => async () => ({}),
    }),
  });
  return app;
}

describe('gatewayInference 429 limit_reason / retry_after & preAdmissionConcurrent contract', () => {
  const headers = { 'idempotency-key': 'idem-key-1' };
  const payload = { operation: 'flow_solve', model: 'text_fast', input: { text: 'hello' } };

  it('keeps flow_chat concurrency cap unchanged at 2', () => {
    expect(GATEWAY_CAPABILITY_PROFILES.flow.flow_chat.limits.concurrent).toBe(2);
  });

  it('preserves exact 3-field preAdmissionConcurrent response on fast concurrent 429 without request_id', async () => {
    mockState.fastResult = { status: 'denied', reason: 'concurrent' };
    const app = await buildApp('api');
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/ai/generate',
        headers,
        payload: { operation: 'api_generate', model: 'text_fast', input: { text: 'hello' } },
      });
      expect(res.statusCode).toBe(429);
      expect(res.headers['retry-after']).toBe('1');
      expect(Object.keys(res.json()).sort()).toEqual(['code', 'error', 'quota_reason']);
      expect(res.json()).toEqual({
        code: 'QUOTA_EXCEEDED',
        error: 'Gateway quota exceeded for this request',
        quota_reason: 'concurrent',
      });
    } finally {
      await app.close();
    }
  });

  it('includes limit_reason and retry_after on non-preAdmission 429s and keeps releaseConcurrencyOnDisconnect', async () => {
    const app = await buildApp('flow');
    try {
      mockState.normalResult = { status: 'denied', requestId: 'req-concurrent', reason: 'concurrent' };
      const concurrent = await app.inject({ method: 'POST', url: '/v1/ai/generate', headers, payload });
      expect(concurrent.statusCode).toBe(429);
      expect(concurrent.headers['retry-after']).toBe('1');
      expect(concurrent.json()).toEqual({
        code: 'QUOTA_EXCEEDED',
        error: 'Gateway quota exceeded for this request',
        request_id: 'req-concurrent',
        quota_reason: 'concurrent',
        limit_reason: 'concurrent',
        retry_after: 1,
      });
      expect(mockState.lastNormalArgs.releaseConcurrencyOnDisconnect).toBe(true);

      mockState.normalResult = { status: 'denied', requestId: 'req-quota', reason: 'requests' };
      const quota = await app.inject({ method: 'POST', url: '/v1/ai/generate', headers, payload });
      expect(quota.statusCode).toBe(429);
      expect(quota.json()).toEqual({
        code: 'QUOTA_EXCEEDED',
        error: 'Gateway quota exceeded for this request',
        request_id: 'req-quota',
        quota_reason: 'requests',
        limit_reason: 'quota',
      });

      mockState.normalResult = { status: 'denied', requestId: 'req-tokens', reason: 'tokens', retryAfterSeconds: 42 };
      const tokens = await app.inject({ method: 'POST', url: '/v1/ai/generate', headers, payload });
      expect(tokens.statusCode).toBe(429);
      expect(tokens.headers['retry-after']).toBe('42');
      expect(tokens.json()).toEqual({
        code: 'QUOTA_EXCEEDED',
        error: 'Gateway quota exceeded for this request',
        request_id: 'req-tokens',
        quota_reason: 'tokens',
        limit_reason: 'quota',
        retry_after: 42,
      });

      mockState.normalResult = { status: 'denied', requestId: 'req-rec', reason: 'recovering' };
      const rec = await app.inject({ method: 'POST', url: '/v1/ai/generate', headers, payload });
      expect(rec.statusCode).toBe(429);
      expect(rec.headers['retry-after']).toBe('1');
      expect(rec.json()).toEqual({
        code: 'QUOTA_EXCEEDED',
        error: 'Gateway quota exceeded for this request',
        request_id: 'req-rec',
        quota_reason: 'recovering',
        limit_reason: 'recovering',
        retry_after: 1,
      });

      mockState.normalResult = { status: 'denied', requestId: 'req-stream', reason: 'concurrent' };
      const streamRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/stream',
        headers,
        payload: { operation: 'flow_chat', model: 'text_fast', input: { text: 'hi' } },
      });
      expect(streamRes.statusCode).toBe(429);
      expect(mockState.lastNormalArgs.releaseConcurrencyOnDisconnect).toBe(true);
    } finally {
      await app.close();
    }
  });
});


it.each([
  ['flow','generate','flow_solve','text_fast',{text:'hello'}],
  ['flow','stream','flow_chat','text_fast',{text:'hello'}],
  ['flow','speak','flow_speak','tts_default',{text:'hello'}],
  ['web','embed','web_embed','embed_default',{texts:['hello']}],
])('applies owner product entitlement only to the verified current role for %s/%s', async (product, kind, operation, model, input) => {
  const accountId = 'a'.repeat(24);
  const identity = { valid:true, role:'owner', product, accountId, verifiedAccountId:accountId,
    email:'user@example.test', installationId:'inst-1' };
  const app = await buildApp(product, identity);
  try {
    // A provider/concurrency denial is still delivered normally to the owner.
    mockState.normalResult = { status:'denied', requestId:'req-owner', reason:'concurrent' };
    const invoke=()=>app.inject({method:'POST',url:'/v1/ai/'+kind,headers:{'idempotency-key':'owner-quota'},payload:{operation,model,input}});
    expect((await invoke()).statusCode).toBe(429);
    expect(mockState.lastNormalArgs.reservation.limits).toEqual({requests:0,tokens:0,concurrent:2});
    identity.role='admin';
    expect((await invoke()).statusCode).toBe(429);
    expect(mockState.lastNormalArgs.reservation.limits).toEqual({requests:10,tokens:100,concurrent:2});
    identity.role='owner';identity.valid=false;
    expect((await invoke()).statusCode).toBe(429);
    expect(mockState.lastNormalArgs.reservation.limits).toEqual({requests:10,tokens:100,concurrent:2});
  } finally { await app.close(); }
});
