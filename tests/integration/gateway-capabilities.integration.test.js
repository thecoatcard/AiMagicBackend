import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeToken } from './helpers/setup.js';
import { parseGenerateInput } from '../../src/gateway/requestContract.js';
import { buildProviderOptions } from '../../src/gateway/geminiRequestOptions.js';

const mocks = vi.hoisted(() => ({
  getActiveInstallation: vi.fn(),
  selectCredential: vi.fn(),
  createInstallationSession: vi.fn(),
}));

vi.mock('../../src/db/installations.js', async importOriginal => ({
  ...await importOriginal(),
  getActiveInstallation: mocks.getActiveInstallation,
}));

vi.mock('../../src/auth/v2Session.js', async importOriginal => ({
  ...await importOriginal(),
  createInstallationSession: mocks.createInstallationSession,
}));
let appEnabled;
let appDisabled;

function tokenFor(product, id = `${product}-inst`) {
  return makeToken({
    email: 'user@test.com',
    product,
    installation_id: id,
    typ: 'gateway_access_v2',
  }, { audience: 'gateway' });
}

beforeAll(async () => {
  const { buildServer } = await import('../../src/server.js');
  const { createGatewayLiveWiring } = await import('../../src/gateway/gatewayLiveWiring.js');
  const liveWiring = createGatewayLiveWiring({ selectCredential: mocks.selectCredential });
  appEnabled = buildServer({
    gateway: {
      ...liveWiring,
      prepare: async () => null,
      prepareStream: async () => null,
      prepareEmbed: async () => null,
    },
  });
  appDisabled = buildServer({ gateway: {} });
  await Promise.all([appEnabled.ready(), appDisabled.ready()]);
});

afterAll(async () => {
  await Promise.all([appEnabled?.close(), appDisabled?.close()]);
});

beforeEach(() => {
  mocks.selectCredential.mockReset().mockResolvedValue(null);
  mocks.createInstallationSession.mockReset();
  mocks.getActiveInstallation.mockImplementation(async installationId => {
    const product = installationId.replace(/-inst$/, '');
    return {
      installation_id: installationId,
      account_email: 'user@test.com',
      product,
    };
  });
});

describe('GET /v1/ai/models and GET /v1/ai/status', () => {
  it('accepts web session tokens on AI routes', async () => {
    const legacyToken = makeToken({ email: 'user@test.com', role: 'user' });
    const modelsRes = await appEnabled.inject({ method: 'GET', url: '/v1/ai/models', headers: { authorization: `Bearer ${legacyToken}` } });
    expect(modelsRes.statusCode).toBe(200);
    const statusRes = await appEnabled.inject({ method: 'GET', url: '/v1/ai/status', headers: { authorization: `Bearer ${legacyToken}` } });
    expect(statusRes.statusCode).toBe(200);
  });

  it.each([
    ['web', ['web_chat', 'web_generate', 'web_embed', 'web_live'], true],
    ['flow', ['flow_chat', 'flow_solve', 'flow_ask', 'flow_cleanup', 'flow_command', 'flow_live', 'flow_speak', 'flow_control', 'flow_voice'], true],
    ['interview', ['interview_chat', 'interview_answer', 'interview_agent', 'interview_live'], true],
    ['dictation', ['dictation_cleanup', 'dictation_ask', 'dictation_command', 'dictation_live', 'dictation_speak'], true],
  ])('returns product-scoped capabilities for %s without leaking provider model IDs', async (product, expectedOps, expectLive) => {
    const token = tokenFor(product);
    const modelsRes = await appEnabled.inject({ method: 'GET', url: '/v1/ai/models', headers: { authorization: `Bearer ${token}` } });
    expect(modelsRes.statusCode).toBe(200);
    expect(modelsRes.headers['cache-control']).toBe('no-store');
    const body = modelsRes.json();
    expect(body.product).toBe(product);
    expect(body.operations.map(op => op.operation).sort()).toEqual([...expectedOps].sort());
    expect(modelsRes.body).not.toContain('gemini-');
    if (product === 'flow') {
      const chat = body.operations.find(op => op.operation === 'flow_chat');
      expect(chat.limits.max_concurrent_requests).toBe(2);
      const voice = body.operations.find(op => op.operation === 'flow_voice');
      expect(voice.limits).not.toHaveProperty('max_concurrent_requests');
      expect(voice.tools).toContain('flow_workflow');
      expect(voice.exclusive_tools).toEqual(['flow_workflow']);
    } else {
      expect(body.operations.every(op => !op.tools.includes('flow_workflow'))).toBe(true);
    }

    const statusRes = await appEnabled.inject({ method: 'GET', url: '/v1/ai/status', headers: { authorization: `Bearer ${token}` } });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toMatchObject({
      status: 'available',
      product,
      capabilities: { http: true, live: expectLive },
    });
  });

  it('advertises only Coatcard Live and keeps it unavailable without Live wiring', async () => {
    const headers = { authorization: `Bearer ${tokenFor('coatcard')}` };
    const models = await appEnabled.inject({ method: 'GET', url: '/v1/ai/models', headers });
    expect(models.statusCode).toBe(200);
    expect(models.json().operations).toEqual([expect.objectContaining({
      operation: 'coatcard_live', models: ['live_voice'], tools: [], enabled: true,
    })]);
    const enabled = await appEnabled.inject({ method: 'GET', url: '/v1/ai/status', headers });
    expect(enabled.json()).toMatchObject({ product: 'coatcard', capabilities: { http: false, live: true } });
    const disabled = await appDisabled.inject({ method: 'GET', url: '/v1/ai/status', headers });
    expect(disabled.json()).toMatchObject({ status: 'unavailable', capabilities: { http: false, live: false } });
    const noCredential = await appEnabled.inject({
      method: 'POST', url: '/v1/ai/live/sessions',
      headers: { ...headers, 'idempotency-key': 'coatcard-no-credential' },
      payload: { operation: 'coatcard_live', model: 'live_voice', tools: [] },
    });
    expect(noCredential.statusCode).toBe(503);
    expect(noCredential.json().code).toBe('GATEWAY_UNAVAILABLE');
  });

  it('preflights without enrollment and rejects unavailable Coatcard voice before installation creation', async () => {
    const headers = { authorization: `Bearer ${makeToken({ email: 'user@test.com', role: 'user' })}` };
    const url = '/auth/v2/coatcard/live/availability';
    const enroll = '/auth/v2/installations/session';
    const payload = { product: 'coatcard', platform: 'windows', version: '1.0', purpose: 'coatcard_live' };
    expect((await appEnabled.inject({ method: 'GET', url })).statusCode).toBe(401);
    const disabled = await appDisabled.inject({ method: 'GET', url, headers });
    expect(disabled.json()).toEqual({ available: false });
    expect(disabled.headers['cache-control']).toBe('no-store');
    expect(mocks.selectCredential).not.toHaveBeenCalled();
    const absent = await appEnabled.inject({ method: 'GET', url, headers });
    expect(absent.json()).toEqual({ available: false });
    expect((await appEnabled.inject({ method: 'POST', url: enroll, headers, payload })).statusCode).toBe(503);
    expect((await appDisabled.inject({ method: 'POST', url: enroll, headers, payload })).statusCode).toBe(503);
    expect((await appEnabled.inject({ method: 'POST', url: enroll, headers, payload: { ...payload, product: 'flow' } })).statusCode).toBe(400);
    expect(mocks.createInstallationSession).not.toHaveBeenCalled();

    mocks.selectCredential.mockResolvedValue('3cdc5326-2007-4f53-8c97-c42603049dec');
    expect((await appEnabled.inject({ method: 'GET', url, headers })).json()).toEqual({ available: true });
    expect(mocks.createInstallationSession).not.toHaveBeenCalled();
    mocks.selectCredential.mockResolvedValueOnce(null);
    expect((await appEnabled.inject({ method: 'POST', url: enroll, headers, payload })).statusCode).toBe(503);
    expect(mocks.createInstallationSession).not.toHaveBeenCalled();
    mocks.createInstallationSession.mockResolvedValue({
      installation: { installation_id: 'coatcard-inst', product: 'coatcard' },
      accessToken: 'fake-access', refreshToken: 'fake-refresh', superseded: 0,
    });
    const eligible = await appEnabled.inject({ method: 'POST', url: enroll, headers, payload });
    expect(eligible.statusCode).toBe(200);
    expect(mocks.createInstallationSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ product: 'coatcard' }));
  });

  it('reports unavailable when neither HTTP nor Live wiring is active', async () => {
    const res = await appDisabled.inject({
      method: 'GET',
      url: '/v1/ai/status',
      headers: { authorization: `Bearer ${tokenFor('dictation')}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'unavailable',
      capabilities: { http: false, live: false },
    });
  });

  it('supports strict responseFormat=json for structured Interview operations', () => {
    expect(parseGenerateInput({ text: 'answer', responseFormat: 'json' })).toEqual({ text: 'answer', responseFormat: 'json' });
    expect(parseGenerateInput({ text: 'answer', responseFormat: 'xml' })).toBeNull();
    expect(buildProviderOptions({ maxOutputTokens: 1024, request: { responseFormat: 'json' } })).toMatchObject({
      maxOutputTokens: 1024,
      generationConfig: { responseMimeType: 'application/json' },
    });
  });
});
