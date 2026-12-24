import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildTestServer, makeToken, makeExpiredToken, mockRedis } from './helpers/setup.js';
import { persistOtp, verifyOtp } from '../../src/auth/otp.js';
import { sendEmail } from '../../src/services/email.js';

let app;

const postOtp = (url, payload = { email: 'user@test.com' }) => app.inject({ method: 'POST', url, payload });

describe('OTP throttle and mail receipts', () => {
  it('announces the observed active IP window and does not read an email window when denied', async () => {
    mockRedis.incr.mockClear().mockResolvedValueOnce(6);
    mockRedis.ttl.mockClear().mockResolvedValueOnce(19);
    const response = await postOtp('/auth/login');
    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('19');
    expect(response.json().code).toBe('RATE_LIMITED');
    expect(mockRedis.incr).toHaveBeenCalledExactlyOnceWith('auth_throttle:login:ip:127.0.0.1');
    expect(mockRedis.ttl).toHaveBeenCalledExactlyOnceWith('auth_throttle:login:ip:127.0.0.1');
  });

  it('uses the verify email window, not the login or IP rate limit', async () => {
    mockRedis.incr.mockResolvedValueOnce(3).mockResolvedValueOnce(11);
    mockRedis.ttl.mockClear().mockResolvedValueOnce(283);
    const response = await postOtp('/auth/verify', { email: 'User@Test.com', otp: '123456' });
    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('283');
    expect(mockRedis.ttl).toHaveBeenCalledExactlyOnceWith('auth_throttle:verify:email:user@test.com');
  });

  it.each([-2, -1, 999, 'not-a-ttl', 'read-error'])('does not invent a cooldown for %s', async ttl => {
    mockRedis.incr.mockResolvedValueOnce(7);
    if (ttl === 'read-error') mockRedis.ttl.mockRejectedValueOnce(new Error('fixture TTL unavailable'));
    else mockRedis.ttl.mockResolvedValueOnce(ttl);
    const response = await postOtp('/auth/login');
    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBeUndefined();
  });

  it('attempts no mail on storage failure and sanitizes the failure receipt', async () => {
    sendEmail.mockClear();
    persistOtp.mockRejectedValueOnce(new Error('private fixture details'));
    const response = await postOtp('/auth/login', { email: 'user@test.com', client: 'coatcard' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'UNAVAILABLE', delivery_status: 'not_attempted' });
    expect(response.body).not.toContain('private fixture');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('saves the scoped code before the mail call and calls acceptance distinct from inbox delivery', async () => {
    persistOtp.mockClear();
    sendEmail.mockClear().mockImplementationOnce(async () => {
      expect(persistOtp).toHaveBeenCalledExactlyOnceWith('user@test.com', '123456', 'coatcard', {issuanceAccountId:'65c0a10123456789abcdef01'});
    });
    const response = await postOtp('/auth/login', { email: 'user@test.com', client: 'coatcard' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ delivery_status: 'accepted', session_client: 'coatcard' });
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('reports the persisted code deadline rather than a hardcoded validity window', async () => {
    const expiresAtMs = Date.now() + 17_000;
    persistOtp.mockResolvedValueOnce({ expiresAtMs });
    const response = await postOtp('/auth/login', { email: 'user@test.com', client: 'coatcard' });
    expect(response.statusCode).toBe(200);
    expect(response.json().expires_at).toBe(new Date(expiresAtMs).toISOString());
    expect(response.json().expires_in).toBeGreaterThan(0);
    expect(response.json().expires_in).toBeLessThanOrEqual(17);
    expect(response.json().message).not.toContain('10 minutes');
  });

  it('reports verification storage outages without starting the login flow', async () => {
    const { getOrCreateUser } = await import('../../src/db/users.js');
    getOrCreateUser.mockClear();
    verifyOtp.mockRejectedValueOnce(new Error('fixture storage unavailable'));
    const result = await postOtp('/auth/verify', { email: 'user@test.com', otp: '123456' });
    expect(result.statusCode).toBe(503);
    expect(result.json()).toEqual({ error: 'Sign-in verification is temporarily unavailable', code: 'UNAVAILABLE' });
    expect(getOrCreateUser).not.toHaveBeenCalled();
  });

  it('does not resend, overwrite, or delete a newer saved OTP after an older mail acknowledgment is lost', async () => {
    const fixtures = { acceptStarted: null, reject: null };
    const acceptedStarted = new Promise(resolve => { fixtures.acceptStarted = resolve; });
    persistOtp.mockClear();
    sendEmail.mockClear().mockImplementationOnce(() => new Promise((_, reject) => {
      fixtures.reject = reject;
      fixtures.acceptStarted();
    }));
    mockRedis.del.mockClear();
    const payload = { email: 'user@test.com', client: 'coatcard' };
    const first = postOtp('/auth/login', payload);
    await acceptedStarted;
    const second = await postOtp('/auth/login', payload);
    expect(second.json().delivery_status).toBe('accepted');
    fixtures.reject(new Error('private fixture acceptance uncertainty'));
    const response = await first;
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ code: 'EMAIL_ERROR', delivery_status: 'unknown' });
    expect(response.body).not.toContain('private fixture');
    expect(persistOtp).toHaveBeenCalledTimes(2);
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(mockRedis.del).not.toHaveBeenCalled();
  });
});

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
      expect(persistOtp).toHaveBeenLastCalledWith('admin@test.com', '123456', 'admin-mobile', {issuanceAccountId:'65c0a10123456789abcdef01'});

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
      const _id = '65c0a10123456789abcdef01';
      verifyOtp.mockResolvedValueOnce({valid:true,issuanceAccountId:_id});
      getOrCreateUser.mockResolvedValueOnce({ _id, email: 'Legacy.Owner@test.com', role: 'owner', plan: 'premium' });
      const response = await app.inject({
        method: 'POST', url: '/auth/verify',
        payload: { email: 'legacy.owner@test.com', otp: '123456' },
      });
      expect(response.statusCode).toBe(200);
      expect(updatePreviousOtp).toHaveBeenLastCalledWith('Legacy.Owner@test.com', '123456', {accountId:_id});
      expect(createSession).toHaveBeenLastCalledWith('Legacy.Owner@test.com', 'owner', 'premium', null, {accountId:_id});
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
    expect(persistOtp).toHaveBeenLastCalledWith(payload.email, '123456', 'coatcard', {issuanceAccountId:'65c0a10123456789abcdef01'});

    const receipt = await app.inject({ method: 'POST', url: '/auth/verify', payload: { ...payload, otp: '123456' } });
    expect(receipt.statusCode).toBe(200);
    expect(receipt.json().session_client).toBe('coatcard');
    expect(verifyOtp).toHaveBeenLastCalledWith(payload.email, '123456', 'coatcard');
    expect(createSession.mock.calls.at(-1)?.[3]).toBe('coatcard');
    expect(updatePreviousOtp).toHaveBeenCalledTimes(before);

    const flow = await app.inject({ method: 'POST', url: '/auth/login', payload: { ...payload, client: 'flow' } });
    expect(flow.statusCode).toBe(200);
    expect(flow.json().session_client).toBe('flow');
    expect(persistOtp).toHaveBeenLastCalledWith(payload.email, '123456', undefined, {issuanceAccountId:'65c0a10123456789abcdef01'});
    const flowReceipt = await app.inject({ method: 'POST', url: '/auth/verify', payload: { ...payload, client: 'flow', otp: '123456' } });
    expect(flowReceipt.statusCode).toBe(200);
    expect(createSession.mock.calls.at(-1)?.[3]).toBe('flow');

    const legacy = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: payload.email } });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json()).not.toHaveProperty('session_client');
    expect(persistOtp).toHaveBeenLastCalledWith(payload.email, '123456', undefined, {issuanceAccountId:'65c0a10123456789abcdef01'});
  });
});


describe('fresh OTP immutable bootstrap',()=>{
  it('passes only the verified persisted database account ID to new session signing',async()=>{
    const {getOrCreateUser}=await import('../../src/db/users.js');
    const {createSession}=await import('../../src/auth/session.js');
    const _id='65c0a10123456789abcdef01',email='user@test.com';
    vi.mocked(getOrCreateUser).mockResolvedValueOnce({_id,email,status:'active',role:'user',plan:'free'});
    verifyOtp.mockResolvedValueOnce({valid:true,issuanceAccountId:_id});
    const res=await app.inject({method:'POST',url:'/auth/verify',payload:{email,otp:'123456',client:'flow',accountId:'caller-injected'}});
    expect(res.statusCode).toBe(200);
    expect(createSession).toHaveBeenLastCalledWith(email,'user','free','flow',{accountId:_id});
    expect(res.json().accountId).toBeUndefined();
  });
});

describe('issuance-bound fresh identity and legacy replay',()=>{
  const email='user@test.com', _id='65c0a10123456789abcdef01', other='65c0a10123456789abcdef02';
  const doc={email,_id,status:'active',role:'user',plan:'free'};
  const verify=()=>postOtp('/auth/verify',{email,otp:'123456',client:'flow'});
  it('refuses promoting a previous or pre-upgrade plain OTP, including replay',async()=>{
    const {getOrCreateUser,getUserForLogin,updatePreviousOtp}=await import('../../src/db/users.js');
    const {createSession}=await import('../../src/auth/session.js');
    for (const result of [{valid:false,reason:'otp_expired_or_not_found'},{valid:true},{valid:false,reason:'otp_expired_or_not_found'}]) {
      verifyOtp.mockResolvedValueOnce(result);
      if(!result.valid) getUserForLogin.mockResolvedValueOnce({...doc,allow_previous_otp:true,previous_otp:'123456',previous_otp_expires_at:new Date(Date.now()+60_000)});
      getOrCreateUser.mockResolvedValueOnce(doc);
      updatePreviousOtp.mockClear();
      expect((await verify()).statusCode).toBe(200);
      expect(createSession).toHaveBeenLastCalledWith(email,'user','free','flow');
      expect(updatePreviousOtp).not.toHaveBeenCalled();
    }
  });
  it('refuses any identity substitution from reused email during verification or final confirmation',async()=>{
    const {getOrCreateUser,getUserForLogin}=await import('../../src/db/users.js');
    const {createSession}=await import('../../src/auth/session.js');
    for(const substituted of [null,{...doc,_id:other}]) {
      verifyOtp.mockResolvedValueOnce({valid:true,issuanceAccountId:_id});
      getOrCreateUser.mockResolvedValueOnce(substituted);
      createSession.mockClear();
      const result=await verify();
      expect(result.statusCode).toBe(401);
      expect(result.json().code).toBe('IDENTITY_REAUTH_REQUIRED');
      expect(createSession).not.toHaveBeenCalled();
    }
    verifyOtp.mockResolvedValueOnce({valid:true,issuanceAccountId:_id});
    getOrCreateUser.mockResolvedValueOnce(doc);
    getUserForLogin.mockResolvedValueOnce({...doc,_id:other});
    const result=await verify();
    expect(result.statusCode).toBe(401);
    expect(createSession).not.toHaveBeenCalled();
  });
  it('requires exclusive new-account creation when issuance saw no account',async()=>{
    const {getOrCreateUser}=await import('../../src/db/users.js');
    const {createSession}=await import('../../src/auth/session.js');
    verifyOtp.mockResolvedValueOnce({valid:true,issuanceAccountId:null});
    getOrCreateUser.mockResolvedValueOnce(null);
    expect((await verify()).statusCode).toBe(401);
    verifyOtp.mockResolvedValueOnce({valid:true,issuanceAccountId:null});
    getOrCreateUser.mockResolvedValueOnce(doc);
    expect((await verify()).statusCode).toBe(200);
    expect(getOrCreateUser).toHaveBeenLastCalledWith(email,undefined,{includeAccountId:true,issuanceAccountId:null});
    expect(createSession).toHaveBeenLastCalledWith(email,'user','free','flow',{accountId:_id});
  });
  it('generates a new code instead of reissuing a reusable previous OTP as fresh identity proof',async()=>{
    const {getUserForLogin}=await import('../../src/db/users.js');
    const {createOtpValue}=await import('../../src/auth/otp.js');
    getUserForLogin.mockResolvedValueOnce({...doc,allow_previous_otp:true,previous_otp:'123456',previous_otp_expires_at:new Date(Date.now()+60_000)});
    createOtpValue.mockReturnValueOnce('123456').mockReturnValueOnce('654321');
    const response=await postOtp('/auth/login',{email,client:'flow'});
    expect(response.statusCode).toBe(200);
    expect(persistOtp).toHaveBeenLastCalledWith(email,'654321',undefined,{issuanceAccountId:_id});
  });
});
