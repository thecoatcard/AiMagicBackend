import { once } from 'node:events';
import { request } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeToken } from './helpers/setup.js';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  getActiveInstallation: vi.fn(),
  existing: vi.fn(),
  fastExisting: vi.fn(),
  legacyFastExisting: vi.fn(),
}));

vi.mock('../../src/gateway/executeGatewayRequest.js', () => ({ executeGatewayRequest: mocks.execute }));
vi.mock('../../src/db/admissions.js', async importOriginal => ({
  ...await importOriginal(), findGatewayAdmissionReplay: mocks.existing,
}));
vi.mock('../../src/gateway/fast/fastStore.js', async importOriginal => ({
  ...await importOriginal(), findFastAdmissionReplay: mocks.fastExisting,
  findLegacyFastAdmissionReplay: mocks.legacyFastExisting,
}));
vi.mock('../../src/db/installations.js', async importOriginal => ({
  ...await importOriginal(),
  getActiveInstallation: mocks.getActiveInstallation,
}));

const requestId = '7eb7fae2-ad22-4106-831a-8a4945814aa2';
const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const installationId = 'web-installation';
const accountEmail = 'user@test.com';
const operation = 'chat_text';
const profile = { models: ['chat'], tools: [] };
const profiles = { web: { [operation]: profile }, flow: { flow_solve: profile } };
const payload = { operation, model: 'chat', input: { text: 'Fixture prompt' } };
const executionContext = {
  credentialId,
  reservation: {
    limits: { requests: 5, tokens: 100, concurrent: 1 },
    units: { requests: 1, tokens: 10, concurrent: 1 },
    quotaTtlSeconds: 60,
    leaseTtlSeconds: 30,
  },
  maxProviderMs: 500,
  dispatch: vi.fn(),
};
const prepare = vi.fn();
let app;
let disabledApp;

function installationToken({ email = accountEmail, product = 'web', id = installationId, ...claims } = {}) {
  return makeToken({
    email, product, installation_id: id, typ: 'gateway_access_v2', ...claims,
  }, { audience: 'gateway' });
}

function installFor({ id = installationId, email = accountEmail, product = 'web' } = {}) {
  return { installation_id: id, account_email: email, product };
}

function post({
  instance = app, token = installationToken(), idempotencyKey = 'request-1', body = payload, url = '/v1/ai/generate',
} = {}) {
  return instance.inject({
    method: 'POST',
    url,
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(idempotencyKey !== null && { 'idempotency-key': idempotencyKey }),
    },
    payload: body,
  });
}

function expectNoAdmission() {
  expect(prepare).not.toHaveBeenCalled();
  expect(mocks.execute).not.toHaveBeenCalled();
  expect(executionContext.dispatch).not.toHaveBeenCalled();
}

beforeAll(async () => {
  const { buildServer } = await import('../../src/server.js');
  app = buildServer({ gateway: { profiles, prepare } });
  disabledApp = buildServer();
  await Promise.all([app.ready(), disabledApp.ready()]);
});

beforeEach(() => {
  mocks.getActiveInstallation.mockReset().mockResolvedValue(installFor());
  mocks.execute.mockReset().mockResolvedValue({
    status: 'succeeded', requestId, value: 'Fixture answer', credentialId,
  });
  prepare.mockReset().mockResolvedValue(executionContext);
  mocks.existing.mockReset().mockResolvedValue(null);
  mocks.fastExisting.mockReset().mockResolvedValue(null);
  executionContext.dispatch.mockClear();
});

afterAll(async () => {
  await Promise.all([app?.close(), disabledApp?.close()]);
});

describe('POST /v1/ai/generate', () => {
  it('blocks disabled or unknown generation settings before admission or provider preparation', async () => {
    const { isGenerationEnabled } = await import('../../src/redis/systemConfig.js');
    isGenerationEnabled.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('fixture unavailable'));
    for (const code of ['GENERATION_DISABLED', 'SYSTEM_CONFIG_UNAVAILABLE']) {
      const res = await post();
      expect(res.statusCode).toBe(503);
      expect(res.json().code).toBe(code);
    }
    expectNoAdmission();
  });

  it.each([false, true])('returns stored replay receipts without fresh model capacity (fast=%s)', async fast => {
    const { config } = await import('../../src/config.js');
    const original = config.fastPathFor;
    config.fastPathFor = () => fast;
    try {
      const lookup = fast ? mocks.fastExisting : mocks.existing;
      lookup.mockResolvedValueOnce({ status: 'replayed', requestId, state: 'SUCCEEDED' })
        .mockResolvedValueOnce({ status: 'conflict', requestId })
        .mockResolvedValueOnce(null);
      prepare.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('pool unavailable')).mockResolvedValueOnce(null);
      const replay = await post();
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual({ request_id: requestId, state: 'SUCCEEDED' });
      const conflict = await post({ body: { ...payload, input: { text: 'different text' } } });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', request_id: requestId });
      const miss = await post({ idempotencyKey: 'another-key' });
      expect(miss.statusCode).toBe(503);
      expect(lookup.mock.calls[0][0]).toMatchObject({ accountEmail, installationId, product: 'web',
        operation, idempotencyKey: 'request-1' });
      expect(mocks.execute).not.toHaveBeenCalled();
      expect(executionContext.dispatch).not.toHaveBeenCalled();
    } finally {
      config.fastPathFor = original;
    }
  });

  it('admits authorized requests with scope from the live installation and limits from the server', async () => {
    const res = await post();

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ request_id: requestId, model_used: 'chat', text: 'Fixture answer' });
    expect(res.body).not.toContain(credentialId);
    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({
      user: expect.objectContaining({ email: accountEmail, product: 'web', installationId, sessionVersion: 'v2' }),
      profile,
      signal: expect.any(AbortSignal),
    }));
    const execution = mocks.execute.mock.calls[0][0];
    expect(execution).toMatchObject({
      ...executionContext,
      request: {
        accountEmail, product: 'web', operation, installationId, idempotencyKey: 'request-1',
      },
      signal: expect.any(AbortSignal),
    });
    expect(execution.request.payload).toMatchObject({ model: 'chat', input: { text: 'Fixture prompt' } });
    expect(mocks.execute).toHaveBeenCalledOnce();
  });

  it('reports case 06 from real gateway dispatches without modifying the HTTP response or routing', async () => {
    const { buildServer } = await import('../../src/server.js');
    const { createGatewayWiring } = await import('../../src/gateway/gatewayWiring.js');
    const { createRoutingShadow } = await import('../../src/gateway/routingShadow.js');
    const { GATEWAY_CAPABILITY_PROFILES } = await import('../../src/gateway/capabilityPolicy.js');
    const { generateContent } = await import('../../src/services/gemini.js');
    const { modelRecommendationRoutes } = await import('../../src/routes/modelRecommendation.js');
    const { default: Fastify } = await import('fastify');
    const mockDecision = vi.fn(async () => ({ status: 200, data: { answers: {
      structured: { type: 'choice', choice: 'prefer_validated_json_candidate', confidence: .9 },
    } } }));
    const shadow = createRoutingShadow({ decide: mockDecision });
    const [weak, strong] = ['fixture-weak', 'fixture-strong'];
    let assigned = strong;
    const wiring = createGatewayWiring({ shadow, decisionRanker: null, selectCredential: async () => credentialId,
      resolveTextModels: async () => [weak, strong], getAssignedModel: async () => assigned });
    const instance = buildServer({ gateway: { ...wiring, profiles: GATEWAY_CAPABILITY_PROFILES } });
    const owner = Fastify();
    owner.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
    owner.register(modelRecommendationRoutes, { shadow, shadowEnabled: true });
    mocks.execute.mockImplementation(async ({ dispatch, signal }) => {
      const result = await dispatch({ requestId, credentialId, signal, credentialKey: 'fixture-provider-secret' });
      return { status: 'succeeded', requestId, value: result.value, credentialId, finishReason: result.finishReason };
    });
    let providerText = '{"a":1}', finishReason = 'STOP';
    vi.mocked(generateContent).mockImplementation(async (_key, model) => {
      expect(model).toBe(assigned);
      return { status: 200, data: { candidates: [{ finishReason, content: { parts: [{ text: providerText }] } }] } };
    });
    const send = (i, responseFormat = 'json') => post({ instance, idempotencyKey: 'structured-' + i,
      body: { operation: 'web_generate', model: 'text_fast', input: { text: 'private fixture prompt',
        ...(responseFormat && { responseFormat }) } } });
    try {
      for (let i = 0; i < 30; i++) expect((await send(i)).statusCode).toBe(200);
      expect(shadow.reports()[0].structuredOutput.status).toBe('insufficient_evidence');
      expect(mockDecision).not.toHaveBeenCalled();
      assigned = weak;
      providerText = '{not-json}';
      for (let i = 30; i < 60; i++) {
        const result = await send(i);
        expect(result.statusCode).toBe(200);
        expect(result.json().text).toBe(providerText);
      }
      await shadow.flush();
      expect(mockDecision).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mockDecision.mock.lastCall[0])).not.toMatch(/private fixture prompt|not-json|fixture-provider-secret/);
      finishReason = 'MAX_TOKENS';
      expect((await send(60)).statusCode).toBe(200);
      finishReason = 'STOP';
      expect((await send(61, null)).statusCode).toBe(200);
      const reportUrl = '/v1/models/gateway-routing/shadow';
      expect((await owner.inject({ url: reportUrl, headers: { role: 'admin' } })).statusCode).toBe(403);
      const result = await owner.inject({ url: reportUrl, headers: { role: 'owner' } });
      expect(result.json().reports.find(row => row.shape === 4)).toMatchObject({
        actualModel: weak, decisionStructuredOutput: 'prefer_validated_json_candidate',
        structuredOutput: { id: 6, status: 'evaluated', baseline: 'prefer_validated_json_candidate',
          actual: { model: weak, verified: 30, invalid: 30, unverified: 1 },
          alternative: { model: strong, verified: 30, invalid: 0 } },
      });
      expect(result.json().reports.find(row => row.shape === 0)).not.toHaveProperty('structuredOutput');
    } finally {
      vi.mocked(generateContent).mockReset();
      await Promise.all([instance.close(), owner.close()]);
    }
  });

  it('reports case 07 only after measuring large PDFs and matching plain text through gateway dispatch', async () => {
    const { buildServer } = await import('../../src/server.js');
    const { createGatewayWiring } = await import('../../src/gateway/gatewayWiring.js');
    const { createRoutingShadow } = await import('../../src/gateway/routingShadow.js');
    const { createRoutingShadowStats } = await import('../../src/gateway/routingShadowStats.js');
    const { GATEWAY_CAPABILITY_PROFILES } = await import('../../src/gateway/capabilityPolicy.js');
    const { LARGE_PDF_BYTES } = await import('../../src/gateway/largeDocumentShadow.js');
    const { generateContent } = await import('../../src/services/gemini.js');
    const stats = createRoutingShadowStats();
    const cohort = { product: 'web', operation: 'web_generate', kind: 'generate' };
    const [weak, strong] = ['fixture-pdf-weak', 'fixture-pdf-strong'];
    for (let i = 0; i < 29; i++) {
      stats.observe(cohort, { model: weak, shape: 16, attemptKind: 'primary', documentOutcome: i < 4 ? 'timed_out' : 'completed' });
      stats.observe(cohort, { model: weak, shape: 0, attemptKind: 'primary', documentOutcome: 'completed' });
      stats.observe(cohort, { model: strong, shape: 16, attemptKind: 'primary', documentOutcome: 'completed' });
    }
    const decide = vi.fn(async () => ({ status: 200, data: { answers: {
      document: { type: 'choice', choice: 'trial_large_document_candidate', confidence: .9 },
    } } }));
    const shadow = createRoutingShadow({ stats, decide });
    let assigned = weak, mode = 'ok';
    const wiring = createGatewayWiring({ shadow, decisionRanker: null, selectCredential: async () => credentialId,
      resolveTextModels: async () => [weak, strong], getAssignedModel: async () => assigned });
    const instance = buildServer({ gateway: { ...wiring, profiles: GATEWAY_CAPABILITY_PROFILES } });
    mocks.execute.mockImplementation(async ({ dispatch, signal }) => {
      try {
        const result = await dispatch({ requestId, credentialId, signal, credentialKey: 'fixture-secret' });
        return result.status === 'SUCCEEDED' ? { status: 'succeeded', requestId, value: result.value, credentialId }
          : { status: 'failed', requestId };
      } catch { return { status: 'unresolved', requestId }; }
    });
    vi.mocked(generateContent).mockImplementation(async () => {
      if (mode === 'timeout') throw Object.assign(new Error('fixture'), { code: 'TIMEOUT' });
      if (mode === 'unknown') throw Object.assign(new Error('fixture'), { code: 'ECONNRESET' });
      return { status: 200, data: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'unchanged' }] } }] } };
    });
    const large = Buffer.alloc(LARGE_PDF_BYTES, 42).toString('base64');
    const send = (i, data) => post({ instance, idempotencyKey: 'pdf-' + i,
      body: { operation: cohort.operation, model: 'text_fast', input: {
        text: 'fixture-authenticated-request', ...(data && { files: [{ mimeType: 'application/pdf', data }] }),
      } } });
    const report = () => shadow.reports().find(row => row.documentClass === 'large_pdf');
    try {
      expect((await send(1)).json().text).toBe('unchanged');
      assigned = strong;
      expect((await send(2, large)).json().text).toBe('unchanged');
      expect(report().largeDocument.status).toBe('insufficient_evidence');
      assigned = weak;
      mode = 'unknown';
      expect((await send(3, large)).statusCode).toBe(409);
      expect(report().largeDocument.status).toBe('insufficient_evidence');
      expect(decide).not.toHaveBeenCalled();
      mode = 'timeout';
      expect((await send(4, large)).statusCode).toBe(409);
      await shadow.flush();
      expect(report()).toMatchObject({ actualModel: weak, decisionLargeDocument: 'trial_large_document_candidate',
        largeDocument: { id: 7, status: 'evaluated', baseline: 'trial_large_document_candidate',
          largePdf: { model: weak, measured: 30, timedOut: 5 }, plain: { model: weak, measured: 30, timedOut: 0 },
          alternative: { model: strong, measured: 30, timedOut: 0 } },
      });
      expect(decide).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(decide.mock.lastCall[0])).not.toMatch(/fixture-authenticated-request|fixture-secret|KioqKioq/);
      mode = 'ok';
      expect((await send(5, 'YWJj')).statusCode).toBe(200);
      expect(report().largeDocument.largePdf.measured).toBe(30);
    } finally {
      vi.mocked(generateContent).mockReset();
      await instance.close();
    }
  }, 20000);

  it('reports case 08 from fresh post-cooldown gateway samples and clears it on a new demotion', async () => {
    const { buildServer } = await import('../../src/server.js');
    const { createGatewayWiring } = await import('../../src/gateway/gatewayWiring.js');
    const { createRoutingShadow } = await import('../../src/gateway/routingShadow.js');
    const { createRoutingShadowStats } = await import('../../src/gateway/routingShadowStats.js');
    const { captureRecoveryPair } = await import('../../src/gateway/modelRecoveryShadow.js');
    const { markModelFailed, resetProviderHealth, MODEL_DEMOTE_MS } = await import('../../src/gateway/providerHealth.js');
    const { GATEWAY_CAPABILITY_PROFILES } = await import('../../src/gateway/capabilityPolicy.js');
    const { generateContent } = await import('../../src/services/gemini.js');
    const [candidate, incumbent] = ['fixture-recovery', 'fixture-incumbent'];
    const now = Date.now();
    markModelFailed(candidate, now - MODEL_DEMOTE_MS - 500);
    const pair = captureRecoveryPair([candidate, incumbent], { documentClass: 'plain' });
    const stats = createRoutingShadowStats();
    const cohort = { product: 'web', operation: 'web_generate', kind: 'generate' };
    for (const model of [candidate, incumbent]) {
      for (let i = 0; i < 29; i++) stats.observe(cohort, {
        model, shape: 0, attemptKind: 'primary', session: pair.session, outcome: 'ok', elapsedMs: 30,
      });
    }
    const decide = vi.fn(async () => ({ status: 200, data: { answers: {
      recovery: { type: 'choice', choice: 'review_model_restoration', confidence: .9 },
    } } }));
    const shadow = createRoutingShadow({ stats, decide });
    let assigned = incumbent;
    const wiring = createGatewayWiring({ shadow, decisionRanker: null, selectCredential: async () => credentialId,
      resolveTextModels: async () => [candidate, incumbent], getAssignedModel: async () => assigned });
    const instance = buildServer({ gateway: { ...wiring, profiles: GATEWAY_CAPABILITY_PROFILES } });
    vi.mocked(generateContent).mockResolvedValue({ status: 200, data: {
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'unchanged' }] } }],
    } });
    mocks.execute.mockImplementation(async ({ dispatch, signal }) => {
      const result = await dispatch({ requestId, credentialId, signal, credentialKey: 'fixture-secret' });
      return { status: 'succeeded', requestId, value: result.value, credentialId };
    });
    const send = i => post({ instance, idempotencyKey: 'recovery-' + i,
      body: { operation: cohort.operation, model: 'text_fast', input: { text: 'fixture request' } } });
    try {
      expect((await send(1)).json().text).toBe('unchanged');
      expect(shadow.reports()[0].modelRecovery.status).toBe('insufficient_evidence');
      assigned = candidate;
      expect((await send(2)).json().text).toBe('unchanged');
      await shadow.flush();
      expect(shadow.reports()[0]).toMatchObject({
        actualModel: candidate, decisionModelRecovery: 'review_model_restoration',
        modelRecovery: { id: 8, candidate: { model: candidate, samples: 30 }, incumbent: { model: incumbent, samples: 30 } },
      });
      expect(decide).toHaveBeenCalledTimes(1);
      markModelFailed(candidate);
      expect(shadow.reports()[0]).toMatchObject({ modelRecovery: { status: 'insufficient_evidence' }, decisionModelRecovery: null });
      assigned = incumbent;
      expect((await send(3)).json().text).toBe('unchanged');
      expect(vi.mocked(generateContent).mock.lastCall[1]).toBe(incumbent);
    } finally {
      vi.mocked(generateContent).mockReset();
      resetProviderHealth();
      await instance.close();
    }
  });

  it('keeps the default server fail closed with an active installation', async () => {
    expect((await post({ instance: disabledApp })).statusCode).toBe(503);
    expectNoAdmission();
  });

  it('accepts a web session token on AI generate routes', async () => {
    // Web sessions are now valid for AI routes (product: 'web')
    const res = await post({ token: makeToken() });
    expect(res.statusCode).not.toBe(401);
  });

  it('rejects a JWT passed in the query even with a valid bearer header', async () => {
    const url = `/v1/ai/generate?token=${encodeURIComponent(installationToken())}`;
    expect((await post({ url, token: null })).statusCode).toBe(401);
    expect((await post({ url })).statusCode).toBe(401);
    expectNoAdmission();
  });

  it('rejects an inactive or unbound installation before policy or execution', async () => {
    mocks.getActiveInstallation
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(installFor({ email: 'different@test.com' }))
      .mockResolvedValueOnce(installFor({ product: 'flow' }));

    for (let index = 0; index < 3; index++) {
      expect((await post()).statusCode).toBe(401);
    }
    expectNoAdmission();
  });

  it('denies a blocked installation account without admitting the request', async () => {
    const email = 'blocked@test.com';
    mocks.getActiveInstallation.mockResolvedValueOnce(installFor({ email }));

    const blocked = await post({ token: installationToken({ email }) });
    expect(blocked.statusCode).toBe(401);
    expect(blocked.json()).toEqual({ error: 'account_unavailable', code: 'UNAUTHORIZED' });
    expectNoAdmission();
  });

  it('fails closed with a sanitized 503 when installation storage is unavailable', async () => {
    mocks.getActiveInstallation.mockRejectedValueOnce(new Error('fixture database unavailable'));

    const unavailable = await post();
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toEqual({ error: 'Authentication service is unavailable', code: 'UNAVAILABLE' });
    expect(unavailable.body).not.toContain('fixture database unavailable');
    expectNoAdmission();
  });

  it('rejects a support session before policy or execution', async () => {
    const res = await post({ token: makeToken({ impersonated: true, role: 'owner' }) });
    expect(res.statusCode).toBe(403);
    expectNoAdmission();
  });

  it('denies a live installation for a product without a policy', async () => {
    mocks.getActiveInstallation.mockResolvedValue(installFor({ product: 'flow' }));

    expect((await post({ token: installationToken({ product: 'flow' }) })).statusCode).toBe(403);
    expectNoAdmission();
  });

  it.each([
    { ...payload, model: 'different-model' },
    { ...payload, tools: ['different-tool'] },
  ])('denies a model or tool outside the server allowlist', async body => {
    expect((await post({ body })).statusCode).toBe(403);
    expectNoAdmission();
  });

  it.each([
    { ...payload, product: 'flow' },
    { ...payload, input: { text: 'Fixture', extra: 'Unsupported' } },
    { ...payload, input: { text: '   ' } },
    { ...payload, tools: [{ name: 'provider-tool' }] },
  ])('rejects fields outside the content contract', async body => {
    expect((await post({ body })).statusCode).toBe(400);
    expectNoAdmission();
  });

  it('requires a single valid idempotency key', async () => {
    for (const idempotencyKey of [null, '', 'request-1,request-2']) {
      expect((await post({ idempotencyKey })).statusCode).toBe(400);
    }
    expectNoAdmission();
  });

  it('rejects an oversized generation body before preparation', async () => {
    const body = { ...payload, input: { text: 'a'.repeat(16 * 1024 * 1024) } };
    expect((await post({ body })).statusCode).toBe(413);
    expectNoAdmission();
  });

  it('maps the existing admission states into safe HTTP responses', async () => {
    mocks.execute
      .mockResolvedValueOnce({ status: 'conflict', requestId })
      .mockResolvedValueOnce({ status: 'denied', requestId, reason: 'requests' })
      .mockResolvedValueOnce({ status: 'replayed', requestId, state: 'SUCCEEDED', value: 'stale result' })
      .mockResolvedValueOnce({ status: 'replayed', requestId, state: 'DISPATCHING' });

    expect((await post()).statusCode).toBe(409);
    const denied = await post();
    expect(denied.statusCode).toBe(429);
    expect(denied.json()).toMatchObject({ code: 'QUOTA_EXCEEDED', quota_reason: 'requests', request_id: requestId });
    const success = await post();
    expect(success.statusCode).toBe(200);
    expect(success.json()).toMatchObject({ request_id: requestId, state: 'SUCCEEDED' });
    expect(success.body).not.toContain('stale result');
    const pending = await post();
    expect(pending.statusCode).toBe(202);
    expect(pending.json()).toMatchObject({ request_id: requestId, state: 'DISPATCHING' });
  });

  it('allows a browser preflight with the idempotency header', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/v1/ai/generate',
      headers: {
        origin: 'http://localhost:3000',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type,idempotency-key',
      },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-headers'].toLowerCase()).toContain('idempotency-key');
    expectNoAdmission();
  });

  it.each(['web', 'flow'])('aborts execution when %s disconnects before response headers, releases only eligible caller slot', async product => {
    mocks.getActiveInstallation.mockResolvedValueOnce(installFor({ product }));
    const entry = new EventTarget();
    const deadline = AbortSignal.timeout(3000);
    let finish;
    let client;
    mocks.execute.mockImplementationOnce(({ signal, releaseConcurrencyOnDisconnect }) => {
      expect(releaseConcurrencyOnDisconnect).toBe(product === 'flow');
      const execution = new Promise(resolve => {
        finish = () => resolve({ status: 'cancelled', requestId });
        signal.addEventListener('abort', finish, { once: true });
      });
      entry.dispatchEvent(new CustomEvent('executing', { detail: signal }));
      return execution;
    });

    try {
      const address = app.server.listening ? 'http://127.0.0.1:' + app.server.address().port : await app.listen({ host: '127.0.0.1', port: 0 });
      const started = once(entry, 'executing', { signal: deadline });
      const body = JSON.stringify(product === 'flow' ? { ...payload, operation: 'flow_solve' } : payload);
      client = request(`${address}/v1/ai/generate`, {
        agent: false,
        method: 'POST',
        headers: {
          authorization: `Bearer ${installationToken({ product })}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'idempotency-key': 'disconnect-1',
        },
      });
      client.on('error', () => {});
      client.end(body);

      const [{ detail: executionSignal }] = await started;
      expect(executionSignal.aborted).toBe(false);
      const aborted = once(executionSignal, 'abort', { signal: deadline });
      client.destroy();
      await aborted;
      expect(executionSignal.aborted).toBe(true);
    } finally {
      client?.destroy();
      finish?.();
    }
  });
});
