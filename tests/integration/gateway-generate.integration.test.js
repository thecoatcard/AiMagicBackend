import { once } from 'node:events';
import { request } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeToken } from './helpers/setup.js';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  getActiveInstallation: vi.fn(),
}));

vi.mock('../../src/gateway/executeGatewayRequest.js', () => ({ executeGatewayRequest: mocks.execute }));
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
const profiles = { web: { [operation]: profile } };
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
  executionContext.dispatch.mockClear();
});

afterAll(async () => {
  await Promise.all([app?.close(), disabledApp?.close()]);
});

describe('POST /v1/ai/generate', () => {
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

  it('aborts execution when the client disconnects before response headers', async () => {
    const entry = new EventTarget();
    const deadline = AbortSignal.timeout(3000);
    let finish;
    let client;
    mocks.execute.mockImplementationOnce(({ signal }) => {
      const execution = new Promise(resolve => {
        finish = () => resolve({ status: 'cancelled', requestId });
        signal.addEventListener('abort', finish, { once: true });
      });
      entry.dispatchEvent(new CustomEvent('executing', { detail: signal }));
      return execution;
    });

    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const started = once(entry, 'executing', { signal: deadline });
      const body = JSON.stringify(payload);
      client = request(`${address}/v1/ai/generate`, {
        agent: false,
        method: 'POST',
        headers: {
          authorization: `Bearer ${installationToken()}`,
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
