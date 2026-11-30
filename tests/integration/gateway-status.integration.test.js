import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeToken } from './helpers/setup.js';

const mocks = vi.hoisted(() => ({ getActiveInstallation: vi.fn(), getStatus: vi.fn() }));

vi.mock('../../src/db/installations.js', async importOriginal => ({
  ...await importOriginal(),
  getActiveInstallation: mocks.getActiveInstallation,
}));
vi.mock('../../src/db/gatewayRequestStatus.js', () => ({ getGatewayRequestStatus: mocks.getStatus }));

const requestId = '7eb7fae2-ad22-4106-831a-8a4945814aa2';
const accountEmail = 'user@test.com';
const installationId = 'status-installation';
const status = {
  request_id: requestId, state: 'SUCCEEDED', operation: 'web_chat', usage: { source: 'observed', total_tokens: 7 },
};
let app;

function token({ product = 'web', email = accountEmail, typ = 'gateway_access_v2' } = {}) {
  return makeToken({ email, product, installation_id: installationId, typ }, { audience: 'gateway' });
}

function get(url = `/v1/ai/requests/${requestId}`, bearer = token()) {
  return app.inject({ method: 'GET', url, headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
}

beforeAll(async () => {
  const { buildServer } = await import('../../src/server.js');
  app = buildServer();
  await app.ready();
});

beforeEach(() => {
  mocks.getActiveInstallation.mockReset().mockResolvedValue({
    installation_id: installationId, account_email: accountEmail, product: 'web',
  });
  mocks.getStatus.mockReset().mockResolvedValue(status);
});

afterAll(() => app?.close());

describe('GET /v1/ai/requests/:requestId', () => {
  it('returns the safe status scoped to account, installation and product', async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(status);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mocks.getStatus).toHaveBeenCalledWith({
      requestId, accountEmail, installationId, product: 'web',
    });
  });

  it('answers 404 when the request belongs to someone else', async () => {
    mocks.getStatus.mockResolvedValue(null);
    const res = await get();
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('NOT_FOUND');
  });

  it('rejects a missing, legacy or query token', async () => {
    expect((await get(undefined, null)).statusCode).toBe(401);
    expect((await get(undefined, makeToken())).statusCode).toBe(401);
    expect((await get(`/v1/ai/requests/${requestId}?token=${encodeURIComponent(token())}`, null)).statusCode).toBe(401);
    expect(mocks.getStatus).not.toHaveBeenCalled();
  });

  it('rejects an installation that is not active for the same account and product', async () => {
    mocks.getActiveInstallation.mockResolvedValue(null);
    expect((await get()).statusCode).toBe(401);
    expect(mocks.getStatus).not.toHaveBeenCalled();
  });

  it('answers 404 for a malformed id without reading the store', async () => {
    expect((await get('/v1/ai/requests/not-a-uuid')).statusCode).toBe(404);
    expect(mocks.getStatus).not.toHaveBeenCalled();
  });

  it('answers 503 when the store fails, without details', async () => {
    mocks.getStatus.mockRejectedValue(new Error('mongo down secret'));
    const res = await get();
    expect(res.statusCode).toBe(503);
    expect(res.body).not.toContain('secret');
  });
});
