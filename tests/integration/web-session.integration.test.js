import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTestServer, makeToken } from './helpers/setup.js';

const mocks = vi.hoisted(() => ({ createInstallationSession: vi.fn() }));

vi.mock('../../src/auth/v2Session.js', async importOriginal => ({
  ...await importOriginal(),
  createInstallationSession: mocks.createInstallationSession,
}));

const SECRET = 'test-web-bff-secret';
let app;

beforeAll(async () => {
  app = await buildTestServer();
});

afterAll(async () => {
  await app?.close();
});

beforeEach(() => {
  mocks.createInstallationSession.mockReset().mockResolvedValue({
    accessToken: 'web-access-1',
    accessExpiresIn: 900,
    refreshToken: 'r'.repeat(48),
    refreshExpiresAt: new Date('2026-12-31T00:00:00.000Z'),
    installation: { installation_id: 'inst-web-1', account_email: 'user@test.com', product: 'web' },
  });
});

describe('POST /auth/v2/web/session', () => {
  it('responds (does not hang) when the BFF secret matches', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/v2/web/session',
      headers: { authorization: `Bearer ${makeToken()}`, 'x-web-bff-secret': SECRET },
      payload: { version: 'web' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ access_token: 'web-access-1' });
  });

  it('returns 503 when the BFF secret is wrong', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/v2/web/session',
      headers: { authorization: `Bearer ${makeToken()}`, 'x-web-bff-secret': 'wrong' },
      payload: { version: 'web' },
    });
    expect(res.statusCode).toBe(503);
    expect(mocks.createInstallationSession).not.toHaveBeenCalled();
  });
});
