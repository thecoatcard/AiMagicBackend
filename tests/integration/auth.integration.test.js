import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { buildTestServer, makeToken, makeExpiredToken } from './helpers/setup.js';

let app;

beforeAll(async () => { app = await buildTestServer(); });
afterAll(async () => { await app.close(); });

// ═══════════════════════════════════════════════════════════════════════════════
// 1. AUTH FLOW — login, verify, logout, /auth/me
// ═══════════════════════════════════════════════════════════════════════════════
describe('Auth Integration', () => {

  // ── POST /auth/login ────────────────────────────────────────────────────────
  describe('POST /auth/login', () => {
    it('should accept { email } and return { message }', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: 'user@test.com' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toHaveProperty('message');
      expect(body.message).toMatch(/OTP/i);
      expect(body.session_client).toBeUndefined();
    });

    it('advertises the isolated staff-mobile session when requested', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: 'owner@test.com', client: 'admin-mobile' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().session_client).toBe('admin-mobile');
    });

    it('should reject missing email with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    });

    it('should reject invalid email format with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: 'not-an-email' },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('Admin mobile sessions', () => {
    it('issues a fresh scoped code and grants staff a dedicated session', async () => {
      const { persistOtp, verifyOtp } = await import('../../src/auth/otp.js');
      const login = await app.inject({
        method: 'POST', url: '/auth/login',
        payload: { email: 'admin@test.com', client: 'admin-mobile' },
      });
      expect(login.statusCode).toBe(200);
      expect(login.json().session_client).toBe('admin-mobile');
      expect(persistOtp).toHaveBeenLastCalledWith('admin@test.com', '123456', 'admin-mobile');

      const verified = await app.inject({
        method: 'POST', url: '/auth/verify',
        payload: { email: 'admin@test.com', otp: '123456', client: 'admin-mobile' },
      });
      expect(verified.statusCode).toBe(200);
      expect(verifyOtp).toHaveBeenLastCalledWith('admin@test.com', '123456', 'admin-mobile');
      const headers = { authorization: `Bearer ${verified.json().token}` };
      expect((await app.inject({ url: '/auth/me', headers })).json().role).toBe('admin');
      expect((await app.inject({ url: '/v1/ai/models', headers })).statusCode).toBe(403);
      const install = await app.inject({
        method: 'POST', url: '/auth/v2/installations/session', headers,
        payload: { product: 'flow', platform: 'windows', version: '1' },
      });
      expect(install.statusCode).toBe(403);
    });

    it('denies an ordinary user and rejects a stale admin role', async () => {
      const login = await app.inject({
        method: 'POST', url: '/auth/login',
        payload: { email: 'user@test.com', client: 'admin-mobile' },
      });
      expect(login.statusCode).toBe(403);

      const token = makeToken({ role: 'admin', client: 'admin-mobile' });
      const response = await app.inject({ url: '/auth/me', headers: { authorization: `Bearer ${token}` } });
      expect(response.statusCode).toBe(401);
      expect(response.json().code).toBe('STAFF_ACCESS_REVOKED');
    });
  });

  // ── POST /auth/verify ──────────────────────────────────────────────────────
  describe('POST /auth/verify', () => {
    it.each(['web', 'flow', 'dictation', 'interview', 'coatcard', 'extension', 'cli'])(
      'keeps the %s slot from OTP request through device logout', async client => {
        const { invalidateSession } = await import('../../src/auth/session.js');
        const identity = { email: 'user@test.com', client };
        const login = await app.inject({ method: 'POST', url: '/auth/login', payload: identity });
        expect(login.json().session_client).toBe(client);
        const verified = await app.inject({
          method: 'POST', url: '/auth/verify', payload: { ...identity, otp: '123456' },
        });
        expect(verified.statusCode).toBe(200);
        const headers = { authorization: 'Bearer ' + verified.json().token };
        expect((await app.inject({ url: '/auth/me', headers })).json().email).toBe(identity.email);
        expect((await app.inject({ method: 'POST', url: '/auth/logout', headers })).statusCode).toBe(200);
        expect(invalidateSession).toHaveBeenLastCalledWith(identity.email, 'new-session-id', client);
      },
    );

    it('does not honor an old admin claim after demotion', async () => {
      const headers = { authorization: 'Bearer ' + makeToken({ role: 'admin' }) };
      expect((await app.inject({ url: '/v1/users', headers })).statusCode).toBe(403);
    });

    it('opens the session using the account email stored before case normalization', async () => {
      const { getOrCreateUser, updatePreviousOtp } = await import('../../src/db/users.js');
      const { createSession } = await import('../../src/auth/session.js');
      getOrCreateUser.mockResolvedValueOnce({ email: 'Legacy.Owner@test.com', role: 'owner', plan: 'premium' });
      const response = await app.inject({
        method: 'POST', url: '/auth/verify',
        payload: { email: 'legacy.owner@test.com', otp: '123456' },
      });
      expect(response.statusCode).toBe(200);
      expect(updatePreviousOtp).toHaveBeenLastCalledWith('Legacy.Owner@test.com', '123456');
      expect(createSession).toHaveBeenLastCalledWith('Legacy.Owner@test.com', 'owner', 'premium', null);
    });

    it('creates the isolated owner-mobile session when the client capability was negotiated', async () => {
      const { createSession } = await import('../../src/auth/session.js');
      const response = await app.inject({
        method: 'POST', url: '/auth/verify',
        payload: { email: 'owner@test.com', otp: '123456', client: 'admin-mobile' },
      });
      expect(response.statusCode).toBe(200);
      expect(createSession).toHaveBeenLastCalledWith('owner@test.com', 'owner', 'premium', 'admin-mobile');
    });

    it('should accept { email, otp } and return { token, message }', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/verify',
        payload: { email: 'user@test.com', otp: '123456' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toHaveProperty('token');
      expect(body).toHaveProperty('message');
      expect(typeof body.token).toBe('string');
      expect(body.token.split('.')).toHaveLength(3); // JWT format: header.payload.signature
    });

    it('should reject invalid OTP with 401', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/verify',
        payload: { email: 'user@test.com', otp: '000000' },
      });
      expect(res.statusCode).toBe(401);
      const body = res.json();
      expect(body).toHaveProperty('error');
      expect(body).toHaveProperty('code', 'OTP_INVALID');
    });

    it('should reject and return too_many_attempts when locked out', async () => {
      const { verifyOtp } = await import('../../src/auth/otp.js');
      verifyOtp.mockImplementationOnce(async () => ({ valid: false, reason: 'too_many_attempts' }));

      const res = await app.inject({
        method: 'POST',
        url: '/auth/verify',
        payload: { email: 'user@test.com', otp: '123456' },
      });
      expect(res.statusCode).toBe(401);
      const body = res.json();
      expect(body.error).toBe('too_many_attempts');
    });

    it('should reject non-6-digit otp with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/verify',
        payload: { email: 'user@test.com', otp: '12' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('should reject missing fields with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/verify',
        payload: { email: 'user@test.com' },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  // ── POST /auth/logout ──────────────────────────────────────────────────────
  describe('POST /auth/logout', () => {
    it('should return { message } with valid token', async () => {
      const token = makeToken();
      const res = await app.inject({
        method: 'POST',
        url: '/auth/logout',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toHaveProperty('message');
      expect(body.message).toMatch(/logged out/i);
    });

    it('should reject without token with 401', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/logout',
      });
      expect(res.statusCode).toBe(401);
    });
  });

  // ── GET /auth/me ───────────────────────────────────────────────────────────
  describe('GET /auth/me', () => {
    it('should return { email, role } with valid token', async () => {
      const token = makeToken();
      const res = await app.inject({
        method: 'GET',
        url: '/auth/me',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toHaveProperty('email', 'user@test.com');
      expect(body).toHaveProperty('role');
    });
  });
});

describe('Coatcard desktop OTP capability', () => {
  it('advertises scoped protocol without requesting any code or exposing account state', async () => {
    const { persistOtp, verifyOtp } = await import('../../src/auth/otp.js');
    const calls = [persistOtp.mock.calls.length, verifyOtp.mock.calls.length];
    const res = await app.inject({ method: 'GET', url: '/auth/capabilities' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({ otp: { coatcardScoped: true }, desktop: { contractVersion: 1, nativeLiveEnrollment: true } });
    expect([persistOtp.mock.calls.length, verifyOtp.mock.calls.length]).toEqual(calls);
  });

  it('issues and verifies the negotiated Coatcard code in its own slot while Flow and older callers stay compatible', async () => {
    const { persistOtp, verifyOtp } = await import('../../src/auth/otp.js');
    const { createSession } = await import('../../src/auth/session.js');
    const { updatePreviousOtp } = await import('../../src/db/users.js');
    const payload = { email: 'user@test.com', client: 'coatcard' };
    const before = updatePreviousOtp.mock.calls.length;
    const login = await app.inject({ method: 'POST', url: '/auth/login', payload });
    expect(login.statusCode).toBe(200);
    expect(login.json().session_client).toBe('coatcard');
    expect(persistOtp).toHaveBeenLastCalledWith(payload.email, '123456', 'coatcard');

    const receipt = await app.inject({ method: 'POST', url: '/auth/verify', payload: { ...payload, otp: '123456' } });
    expect(receipt.statusCode).toBe(200);
    expect(receipt.json().session_client).toBe('coatcard');
    expect(verifyOtp).toHaveBeenLastCalledWith(payload.email, '123456', 'coatcard');
    expect(createSession.mock.calls.at(-1)?.[3]).toBe('coatcard');
    expect(updatePreviousOtp).toHaveBeenCalledTimes(before);

    const flow = await app.inject({ method: 'POST', url: '/auth/login', payload: { ...payload, client: 'flow' } });
    expect(flow.statusCode).toBe(200);
    expect(flow.json().session_client).toBe('flow');
    expect(persistOtp).toHaveBeenLastCalledWith(payload.email, '123456');
    const flowReceipt = await app.inject({ method: 'POST', url: '/auth/verify', payload: { ...payload, client: 'flow', otp: '123456' } });
    expect(flowReceipt.statusCode).toBe(200);
    expect(createSession.mock.calls.at(-1)?.[3]).toBe('flow');

    const legacy = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: payload.email } });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json()).not.toHaveProperty('session_client');
    expect(persistOtp).toHaveBeenLastCalledWith(payload.email, '123456');
  });
});
