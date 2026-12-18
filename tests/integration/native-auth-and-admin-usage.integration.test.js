import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAdminToken, makeToken } from './helpers/setup.js';
import { getDb } from '../../src/db/client.js';

const mocks = vi.hoisted(() => ({
  createInstallationSession: vi.fn(),
  rotateInstallationSession: vi.fn(),
  findActiveRefreshToken: vi.fn(),
  revokeRefreshTokensForInstallation: vi.fn(),
  revokeInstallation: vi.fn(),
}));

vi.mock('../../src/auth/v2Session.js', async importOriginal => ({
  ...await importOriginal(),
  createInstallationSession: mocks.createInstallationSession,
  rotateInstallationSession: mocks.rotateInstallationSession,
}));
vi.mock('../../src/db/refreshTokens.js', async importOriginal => ({
  ...await importOriginal(),
  findActiveRefreshToken: mocks.findActiveRefreshToken,
  revokeRefreshTokensForInstallation: mocks.revokeRefreshTokensForInstallation,
}));
vi.mock('../../src/db/installations.js', async importOriginal => ({
  ...await importOriginal(),
  getActiveInstallation: async id => ({ installation_id: id, account_email: 'user@test.com', product: 'flow' }),
  revokeInstallation: mocks.revokeInstallation,
}));

let app;

beforeAll(async () => {
  const { buildServer } = await import('../../src/server.js');
  app = buildServer();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
});

beforeEach(() => {
  mocks.createInstallationSession.mockReset();
  mocks.rotateInstallationSession.mockReset();
  mocks.findActiveRefreshToken.mockReset().mockResolvedValue({ installation_id: 'inst-flow-1', account_email: 'user@test.com' });
  mocks.revokeRefreshTokensForInstallation.mockReset().mockResolvedValue(1);
  mocks.revokeInstallation.mockReset().mockResolvedValue(undefined);
});

describe('Native installation auth & admin gateway usage analytics', () => {
  it('does not advertise Coatcard Live before API readiness or after readiness is lost mid-check', async () => {
    const { buildServer } = await import('../../src/server.js');
    let ready = false;
    const prepareLive = vi.fn().mockResolvedValue({ credentialId: 'fixture-credential' });
    const createUpstream = vi.fn();
    const instance = buildServer({ isReady: () => ready, gateway: {
      profiles: { coatcard: { coatcard_live: { kind: 'live', models: ['live_voice'], tools: [] } } },
      prepareLive, createUpstream, ticketStore: {}, durability: {},
    } });
    const token = makeToken({ email: 'user@test.com', role: 'user', plan: 'pro' });
    const read = () => instance.inject({
      method: 'GET', url: '/auth/v2/coatcard/live/availability', headers: { authorization: 'Bearer ' + token },
    });
    try {
      expect((await read()).json()).toEqual({ available: false });
      expect(prepareLive).not.toHaveBeenCalled();
      ready = true;
      expect((await read()).json()).toEqual({ available: true });
      prepareLive.mockImplementationOnce(async () => {
        ready = false;
        return { credentialId: 'fixture-credential' };
      });
      expect((await read()).json()).toEqual({ available: false });
      expect(createUpstream).not.toHaveBeenCalled();
    } finally {
      await instance.close();
    }
  });

  it('measures explicit eligible Coatcard Live enrollments without changing authentication', async () => {
    const { default: Fastify } = await import('fastify');
    const { authRoutes } = await import('../../src/routes/auth.js');
    const stageShadow = { observe: vi.fn() };
    const checkCoatcardLive = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const isolated = Fastify();
    isolated.register(authRoutes, { checkCoatcardLive, stageShadow });
    const token = makeToken({ email: 'user@test.com', role: 'user', plan: 'pro' });
    const payload = { product: 'coatcard', purpose: 'coatcard_live', platform: 'windows', version: '1.0.0' };
    const send = changes => isolated.inject({ method: 'POST', url: '/auth/v2/installations/session',
      headers: { authorization: 'Bearer ' + token }, payload: { ...payload, ...changes } });
    mocks.createInstallationSession.mockResolvedValue({ accessToken: 'fixture token', accessExpiresIn: 900,
      installation: { installation_id: 'fixture-id', product: 'coatcard' } });
    try {
      expect((await send({ product: 'flow' })).statusCode).toBe(400);
      expect(stageShadow.observe).not.toHaveBeenCalled();
      expect((await send()).statusCode).toBe(503);
      expect((await send()).statusCode).toBe(200);
      expect((await send({ purpose: undefined })).statusCode).toBe(200);
      expect(stageShadow.observe.mock.calls).toEqual([['enrollment_failed'], ['enrollment_ok']]);
    } finally { await isolated.close(); }
  });


  it('registers, refreshes, and logs out a native installation session (rejecting product=web)', async () => {
    const token = makeToken({ email: 'user@test.com', role: 'user', plan: 'pro' });
    mocks.createInstallationSession.mockResolvedValue({
      accessToken: 'v2-access-1',
      accessExpiresIn: 900,
      refreshToken: 'r'.repeat(48),
      refreshExpiresAt: new Date('2026-12-31T00:00:00.000Z'),
      installation: { installation_id: 'inst-flow-1', account_email: 'user@test.com', product: 'flow' },
    });

    // Reject product=web on native route
    const bad = await app.inject({
      method: 'POST',
      url: '/auth/v2/installations/session',
      headers: { authorization: `Bearer ${token}` },
      payload: { product: 'web', platform: 'windows', version: '1.0.0' },
    });
    expect(bad.statusCode).toBe(400);

    // Exercise the real audit repository with its local collection fixture.
    const auditLog = await import('../../src/db/auditLog.js');
    const productionAudit = await vi.importActual('../../src/db/auditLog.js');
    vi.mocked(auditLog.recordAuditLog).mockImplementationOnce(productionAudit.recordAuditLog);
    const db = await getDb();
    const auditCollection = db.collection('audit_log');
    auditCollection.insertOne.mockClear();

    // Register flow installation
    const created = await app.inject({
      method: 'POST',
      url: '/auth/v2/installations/session',
      headers: { authorization: `Bearer ${token}` },
      payload: { product: 'flow', platform: 'windows', version: '1.0.0' },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({
      installation_id: 'inst-flow-1',
      product: 'flow',
      access_token: 'v2-access-1',
      access_expires_in: 900,
    });

    expect(auditCollection.insertOne).toHaveBeenCalledWith({
      actor_email: 'user@test.com', action: 'installation_login', target_email: null,
      meta: { product: 'flow', platform: 'windows', installation_id: 'inst-flow-1' },
      created_at: expect.any(Date),
    });

    // Refresh
    mocks.rotateInstallationSession.mockResolvedValue({
      status: 'rotated',
      accessToken: 'v2-access-2',
      accessExpiresIn: 900,
      refreshToken: 's'.repeat(48),
      refreshExpiresAt: new Date('2026-12-31T00:00:00.000Z'),
      installation: { installation_id: 'inst-flow-1', product: 'flow' },
      user: { email: 'user@test.com', role: 'user', plan: 'pro' },
    });
    const refreshed = await app.inject({
      method: 'POST',
      url: '/auth/v2/installations/refresh',
      payload: { refresh_token: 'r'.repeat(48), installation_id: 'inst-flow-1' },
    });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().access_token).toBe('v2-access-2');

    // Logout
    const out = await app.inject({
      method: 'POST',
      url: '/auth/v2/installations/logout',
      payload: { refresh_token: 's'.repeat(48), installation_id: 'inst-flow-1' },
    });
    expect(out.statusCode).toBe(200);
    expect(out.json()).toEqual({ logged_out: true });
    expect(mocks.revokeInstallation).toHaveBeenCalledWith('inst-flow-1', 'logout');
    expect(mocks.revokeRefreshTokensForInstallation).toHaveBeenCalledWith('inst-flow-1', 'logout');
  });

  it('exposes only the confirmed native recovery outcome without account or device details', async () => {
    const request = {
      method: 'POST',
      url: '/auth/v2/installations/refresh',
      payload: { refresh_token: 'r'.repeat(48), installation_id: 'inst-demo-1' },
    };
    mocks.rotateInstallationSession.mockResolvedValueOnce({ status: 'installation_revoked' });
    const revoked = await app.inject(request);
    expect(revoked.statusCode).toBe(401);
    expect(revoked.json()).toEqual({ error: 'installation_revoked', code: 'UNAUTHORIZED' });
    mocks.rotateInstallationSession.mockResolvedValueOnce({ status: 'invalid' });
    const unknown = await app.inject(request);
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toEqual({ error: 'Invalid refresh token', code: 'UNAUTHORIZED' });
  });

  it('ignores an unrelated client-supplied device ID without revoking either device', async () => {
    const response = await app.inject({
      method: 'POST', url: '/auth/v2/installations/logout',
      payload: { refresh_token: 'x'.repeat(48), installation_id: 'inst-another-device' },
    });
    expect(response.json()).toEqual({ logged_out: true });
    expect(mocks.revokeInstallation).not.toHaveBeenCalled();
    expect(mocks.revokeRefreshTokensForInstallation).not.toHaveBeenCalled();
  });

  it('serves GET /v1/admin/ai/usage to admins and blocks regular users', async () => {
    const userRes = await app.inject({
      method: 'GET',
      url: '/v1/admin/ai/usage',
      headers: { authorization: `Bearer ${makeToken({ role: 'user' })}` },
    });
    expect(userRes.statusCode).toBe(403);

    const blockedCursor = await app.inject({
      method: 'GET',
      url: '/v1/admin/ai/usage?event_cursor=synthetic',
      headers: { authorization: 'Bearer ' + makeToken({ role: 'user' }) },
    });
    expect(blockedCursor.statusCode).toBe(403);

    const now = new Date('2026-12-01T00:00:00.000Z');
    const aggregateResults = [
      [{ _id: 'flow', requests: 12, succeeded: 11, failed: 1, cancelled: 0, unresolved: 0, observed_tokens: 5000, estimated_tokens: 0 }],
      [{ counts: [{ total: 1 }], rows: [{ _id: 'alice@test.com', requests: 12, succeeded: 11, failed: 1, products: ['flow', 'dictation'], observed_tokens: 5000, estimated_tokens: 0, last_active: now }] }],
    ];
    let aggIdx = 0;
    vi.mocked(getDb).mockResolvedValue({
      collection: () => ({
        find: () => ({
          sort: () => ({
            limit: () => ({
              toArray: async () => [{
                _id: 'attempt-final:1',
                request_id: 'req-1',
                account_email: 'alice@test.com',
                product: 'flow',
                operation: 'flow_chat',
                status: 'SUCCEEDED',
                occurred_at: now,
                latency_ms: 420,
                retries: 0,
                usage: { source: 'observed', total_tokens: 500 },
              }],
            }),
          }),
        }),
        aggregate: () => ({ toArray: async () => aggregateResults[aggIdx++] ?? [] }),
      }),
    });

    const adminRes = await app.inject({
      method: 'GET',
      url: '/v1/admin/ai/usage?product=flow',
      headers: { authorization: `Bearer ${makeAdminToken()}` },
    });
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.json()).toMatchObject({
      totals: { total_requests: 12, succeeded: 11, failed: 1, observed_tokens: 5000 },
      by_product: [{ product: 'flow', requests: 12 }],
      by_user_page: { total: 1, has_more: false, next_cursor: null },
      by_user: [{ email: 'alice@test.com', requests: 12, products: ['dictation', 'flow'] }],
      recent_events: [{ email: 'alice@test.com', product: 'flow', operation: 'flow_chat' }],
    });
  });
});
