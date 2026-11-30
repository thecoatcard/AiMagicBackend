import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeToken } from './helpers/setup.js';

const mocks = vi.hoisted(() => ({ execute: vi.fn(), getActiveInstallation: vi.fn() }));

vi.mock('../../src/gateway/executeGatewayRequest.js', () => ({ executeGatewayRequest: mocks.execute }));
vi.mock('../../src/db/installations.js', async importOriginal => ({
  ...await importOriginal(),
  getActiveInstallation: mocks.getActiveInstallation,
}));

const requestId = '7eb7fae2-ad22-4106-831a-8a4945814aa2';
const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const accountEmail = 'user@test.com';
const installationId = 'embed-installation';
const operation = 'search_embedding';
const profile = { kind: 'embed', models: ['search'], tools: [] };
const profiles = { web: { [operation]: profile, chat_text: { models: ['search'], tools: [] } } };
const payload = { operation, model: 'search', input: { texts: ['First document', 'Second document'] } };
const embeddings = [[1, 2], [3, 4]];
const prepareEmbed = vi.fn();
const prepare = vi.fn();
const dispatch = vi.fn();
const executionContext = {
  credentialId,
  reservation: {
    limits: { requests: 5, tokens: 100, concurrent: 1 },
    units: { requests: 1, tokens: 10, concurrent: 1 },
    quotaTtlSeconds: 60,
    leaseTtlSeconds: 30,
  },
  maxProviderMs: 500,
  dispatch,
};

let app;
let disabledApp;

function installationToken(product = 'web') {
  return makeToken({ email: accountEmail, product, installation_id: installationId, typ: 'gateway_access_v2' },
    { audience: 'gateway' });
}

function post({
  instance = app, token = installationToken(), idempotencyKey = 'embed-1', body = payload, url = '/v1/ai/embed',
} = {}) {
  return instance.inject({
    method: 'POST',
    url,
    headers: {
      authorization: `Bearer ${token}`,
      ...(idempotencyKey !== null && { 'idempotency-key': idempotencyKey }),
    },
    payload: body,
  });
}

function expectNoAdmission() {
  expect(prepareEmbed).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(mocks.execute).not.toHaveBeenCalled();
}

beforeAll(async () => {
  const { buildServer } = await import('../../src/server.js');
  app = buildServer({ gateway: { profiles, prepare, prepareEmbed } });
  disabledApp = buildServer();
  await Promise.all([app.ready(), disabledApp.ready()]);
});

beforeEach(() => {
  mocks.getActiveInstallation.mockReset().mockResolvedValue({
    installation_id: installationId, account_email: accountEmail, product: 'web',
  });
  mocks.execute.mockReset().mockResolvedValue({
    status: 'succeeded', requestId, value: { embeddings, credential_id: credentialId },
  });
  prepareEmbed.mockReset().mockResolvedValue(executionContext);
  prepare.mockReset();
});

afterAll(async () => {
  await Promise.all([app?.close(), disabledApp?.close()]);
});

describe('POST /v1/ai/embed', () => {
  it('uses live installation scope and server limits and returns only embedding fields', async () => {
    const result = await post();

    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ request_id: requestId, model_used: 'search', embeddings });
    expect(prepareEmbed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      profile,
      user: expect.objectContaining({ email: accountEmail, product: 'web', installationId, sessionVersion: 'v2' }),
      signal: expect.any(AbortSignal),
    }));
    expect(prepare).not.toHaveBeenCalled();
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ...executionContext,
      request: expect.objectContaining({
        accountEmail, installationId, product: 'web', operation, idempotencyKey: 'embed-1',
        payload: expect.objectContaining({ model: 'search', input: payload.input }),
      }),
      signal: expect.any(AbortSignal),
    }));
  });

  it('remains disabled in the default server even for a valid installation', async () => {
    expect((await post({ instance: disabledApp })).statusCode).toBe(503);
    expectNoAdmission();
  });

  it('denies a legacy session and an inactive installation before preparation', async () => {
    expect((await post({ token: makeToken() })).statusCode).toBe(401);
    mocks.getActiveInstallation.mockResolvedValueOnce(null);
    expect((await post()).statusCode).toBe(401);
    expectNoAdmission();
  });

  it('denies a valid installation from an unentitled product', async () => {
    mocks.getActiveInstallation.mockResolvedValueOnce({
      installation_id: installationId, account_email: accountEmail, product: 'flow',
    });
    expect((await post({ token: installationToken('flow') })).statusCode).toBe(403);
    expectNoAdmission();
  });

  it('keeps generate and embedding entitlements separate', async () => {
    expect((await post({ body: { ...payload, operation: 'chat_text' } })).statusCode).toBe(403);
    expect((await post({
      url: '/v1/ai/generate',
      body: { operation, model: 'search', input: { text: 'Document' } },
    })).statusCode).toBe(403);
    expectNoAdmission();
  });

  it('denies an unapproved model before preparation', async () => {
    expect((await post({ body: { ...payload, model: 'different' } })).statusCode).toBe(403);
    expectNoAdmission();
  });

  it.each([
    ['empty batch', { ...payload, input: { texts: [] } }],
    ['large batch', { ...payload, input: { texts: Array(33).fill('Document') } }],
    ['blank text', { ...payload, input: { texts: ['Document', '   '] } }],
    ['non-text input', { ...payload, input: { texts: ['Document', 1] } }],
    ['tools', { ...payload, tools: [] }],
    ['client-supplied account', { ...payload, accountEmail: 'other@test.com' }],
  ])('rejects %s before preparation', async (_name, body) => {
    expect((await post({ body })).statusCode).toBe(400);
    expectNoAdmission();
  });

  it('requires a single valid idempotency key', async () => {
    expect((await post({ idempotencyKey: null })).statusCode).toBe(400);
    expect((await post({ idempotencyKey: 'first,second' })).statusCode).toBe(400);
    expectNoAdmission();
  });

  it('rejects an oversized body before preparation', async () => {
    const body = { ...payload, input: { texts: ['a'.repeat(64 * 1024)] } };
    expect((await post({ body })).statusCode).toBe(413);
    expectNoAdmission();
  });

  it('reports replay state without returning an embedding and rejects a payload conflict', async () => {
    mocks.execute
      .mockResolvedValueOnce({ status: 'replayed', requestId, state: 'SUCCEEDED', value: { embeddings } })
      .mockResolvedValueOnce({ status: 'conflict', requestId });

    const replay = await post();
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ request_id: requestId, state: 'SUCCEEDED' });
    const conflict = await post({ body: { ...payload, input: { texts: ['A different document'] } } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ request_id: requestId, code: 'IDEMPOTENCY_CONFLICT' });
  });
});
