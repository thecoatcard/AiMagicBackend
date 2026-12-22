import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { makeAdminToken, makeToken } from './helpers/setup.js';
import { config } from '../../src/config.js';
import { isMaintenanceMode } from '../../src/redis/systemConfig.js';

const mocks = vi.hoisted(() => ({
  installation: vi.fn(), active: vi.fn(), credential: vi.fn(), upstream: vi.fn(), admit: vi.fn(),
}));
vi.mock('../../src/auth/v2Session.js', async importOriginal => ({
  ...await importOriginal(), createInstallationSession: mocks.installation,
}));
vi.mock('../../src/db/installations.js', async importOriginal => ({
  ...await importOriginal(), getActiveInstallation: mocks.active,
}));

const credential = '3cdc5326-2007-4f53-8c97-c42603049dec';
const availability = '/auth/v2/coatcard/live/availability';
const native = '/auth/v2/installations/session';
const enrollment = { product: 'coatcard', purpose: 'coatcard_live', platform: 'windows', version: '0.2.0' };
const requestedLive = { operation: 'coatcard_live', model: 'live_voice', tools: ['maya_chat'] };
const legacy = () => makeToken({ email: 'user@test.com' });
const installed = (product = 'coatcard') => makeToken({
  email: 'user@test.com', product, installation_id: product + '-inst', typ: 'gateway_access_v2',
}, { audience: 'gateway' });
let apps;
let ready;

async function server({ global = true, coatcard = true, profile = true } = {}) {
  config.gatewayLiveEnabled = global;
  config.gatewayCoatcardLiveEnabled = coatcard;
  const { buildServer } = await import('../../src/server.js');
  const { createGatewayLiveWiring } = await import('../../src/gateway/gatewayLiveWiring.js');
  const gateway = createGatewayLiveWiring({
    coatcardLiveEnabled: profile,
    selectCredential: mocks.credential,
    createUpstreamImpl: mocks.upstream,
  });
  const app = buildServer({
    gateway: { ...gateway, durability: { admit: mocks.admit } },
    isReady: () => ready,
  });
  apps.push(app);
  await app.ready();
  return app;
}

const headers = token => token ? { authorization: 'Bearer ' + token } : {};
function query(app, token = legacy(), url = availability) {
  return app.inject({ method: 'GET', url, headers: headers(token) });
}
function enroll(app, payload = enrollment, token = legacy()) {
  return app.inject({ method: 'POST', url: native, headers: headers(token), payload });
}

beforeEach(() => {
  apps = [];
  ready = true;
  for (const mock of Object.values(mocks)) mock.mockReset();
  isMaintenanceMode.mockReset();
  isMaintenanceMode.mockResolvedValue(false);
  mocks.credential.mockResolvedValue(credential);
  mocks.installation.mockImplementation(async ({ product }) => ({
    installation: { installation_id: product + '-inst', product },
    accessToken: 'mock-native-access', refreshToken: 'mock-native-refresh', accessExpiresIn: 900, superseded: 0,
  }));
  mocks.active.mockImplementation(async installationId => ({
    installation_id: installationId, account_email: 'user@test.com', product: installationId.replace(/-inst$/, ''),
  }));
  mocks.admit.mockResolvedValue({ status: 'denied' });
});

afterEach(async () => {
  await Promise.all(apps.map(app => app.close()));
  expect(mocks.upstream).not.toHaveBeenCalled();
  delete config.gatewayLiveEnabled;
  delete config.gatewayCoatcardLiveEnabled;
});

it.each([
  { global: true, coatcard: false },
  { global: false, coatcard: true },
  { global: true, coatcard: true, profile: false },
])('does not advertise or enroll without both rollout gates and the real Coatcard profile: %j', async opts => {
  const app = await server(opts);
  const preflight = await query(app);
  expect(preflight.statusCode).toBe(200);
  expect(preflight.headers['cache-control']).toBe('no-store');
  expect(preflight.json()).toEqual({ available: false });
  const response = await enroll(app);
  expect(response.statusCode).toBe(503);
  expect(response.json().code).toBe('GATEWAY_UNAVAILABLE');
  expect((await query(app, installed(), '/v1/ai/status')).json()).toMatchObject({ product: 'coatcard', capabilities: { live: false } });
  expect(mocks.credential).not.toHaveBeenCalled();
  expect(mocks.installation).not.toHaveBeenCalled();
  expect(mocks.admit).not.toHaveBeenCalled();
});

it('preflights without minting or exposing eligibility details and rechecks before the explicit enrollment', async () => {
  const app = await server();
  const unauthorized = await query(app, null);
  expect(unauthorized.statusCode).toBe(401);
  expect(unauthorized.headers['cache-control']).toBe('no-store');

  const eligible = await query(app);
  expect(eligible.json()).toEqual({ available: true });
  expect(eligible.body).not.toContain(credential);
  expect(mocks.credential).toHaveBeenCalledExactlyOnceWith({ product: 'coatcard' });
  expect(mocks.installation).not.toHaveBeenCalled();
  expect(mocks.admit).not.toHaveBeenCalled();

  mocks.credential.mockResolvedValueOnce(null);
  expect((await enroll(app)).statusCode).toBe(503);
  expect(mocks.installation).not.toHaveBeenCalled();

  const accepted = await enroll(app);
  expect(accepted.statusCode).toBe(200);
  expect(accepted.headers['cache-control']).toBe('no-store');
  expect(accepted.json()).toMatchObject({ product: 'coatcard', installation_id: 'coatcard-inst', access_expires_in: 900 });
  expect(mocks.installation).toHaveBeenCalledExactlyOnceWith({
    accountEmail: 'user@test.com', role: 'user', plan: 'free', product: 'coatcard', platform: 'windows', version: '0.2.0', publicKey: null,
  });
  expect(mocks.admit).not.toHaveBeenCalled();
});

it('fails closed on credential errors, startup readiness changes, and ordinary-account maintenance', async () => {
  const app = await server();
  mocks.credential.mockRejectedValueOnce(new Error('synthetic private credential failure'));
  expect((await query(app)).json()).toEqual({ available: false });
  mocks.credential.mockImplementationOnce(async () => { ready = false; return credential; });
  expect((await enroll(app)).statusCode).toBe(503);
  expect((await query(app)).json()).toEqual({ available: false });
  ready = true;
  isMaintenanceMode.mockResolvedValue(true);
  expect((await query(app)).json()).toEqual({ available: false });
  expect((await enroll(app)).statusCode).toBe(503);
  expect(mocks.installation).not.toHaveBeenCalled();
  expect((await query(app, makeAdminToken())).json()).toEqual({ available: true });
});

it('rejects purposeful mismatch and non-bootstrap principals without affecting ordinary installation auth', async () => {
  const app = await server();
  expect((await enroll(app, { ...enrollment, product: 'flow' })).statusCode).toBe(400);
  expect((await enroll(app, { ...enrollment, purpose: 'unlisted' })).statusCode).toBe(400);
  const staffMobile = makeAdminToken({ client: 'admin-mobile' });
  const support = makeToken({ impersonated: true, impersonator: 'owner@test.com' });
  for (const token of [staffMobile, support, installed('flow')]) {
    expect((await query(app, token)).json()).toEqual({ available: false });
    expect((await enroll(app, enrollment, token)).statusCode).toBe(403);
  }
  expect(mocks.credential).not.toHaveBeenCalled();
  expect(mocks.installation).not.toHaveBeenCalled();

  const ordinary = await enroll(app, { product: 'flow', platform: 'windows', version: '1.0' });
  expect(ordinary.statusCode).toBe(200);
  expect(ordinary.json()).toMatchObject({ product: 'flow' });
  expect(mocks.installation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ product: 'flow' }));
  expect(mocks.credential).not.toHaveBeenCalled();
});

it('advertises and admits the native client exact Maya tool under the Coatcard profile only', async () => {
  const app = await server();
  const res = await query(app, installed(), '/v1/ai/models');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ product: 'coatcard', operations: [{
    operation: 'coatcard_live', kind: 'live', models: ['live_voice'], tools: ['maya_chat'], enabled: true,
  }] });
  expect(res.body).not.toContain('gemini-');
  expect((await query(app, installed(), '/v1/ai/status')).json()).toMatchObject({ product: 'coatcard', capabilities: { http: false, live: true } });
  const admit = (product, payload, key) => app.inject({
    method: 'POST', url: '/v1/ai/live/sessions', headers: { ...headers(installed(product)), 'idempotency-key': key }, payload,
  });
  // A deliberately denying synthetic durability fixture proves the approved request reaches admission.
  expect((await admit('coatcard', requestedLive, 'coatcard-current-native-client')).statusCode).toBe(429);
  expect(mocks.admit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(requestedLive));
  expect((await admit('coatcard', { ...requestedLive, tools: ['report_question'] }, 'coatcard-other-tool')).statusCode).toBe(403);
  expect((await admit('flow', requestedLive, 'non-coatcard-tool')).statusCode).toBe(403);
  expect(mocks.admit).toHaveBeenCalledTimes(1);
});
