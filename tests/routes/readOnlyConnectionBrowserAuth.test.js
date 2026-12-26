import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MongoClient } from 'mongodb';
import Redis from 'ioredis';
import { Writable } from 'node:stream';
import { randomBytes, randomUUID } from 'node:crypto';
const shared = vi.hoisted(() => ({ redis: null }));
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => shared.redis }));
import { persistOtp, verifyOtp } from '../../src/auth/otp.js';
import { browserAuthRoutes, createReadOnlyConnectionBrowserAuth,
  READ_ONLY_BROWSER_AUTH_PATH as BASE, READ_ONLY_BROWSER_AUTH_COOKIE as COOKIE,
} from '../../src/services/readOnlyConnectionBrowserAuth.js';

const mongoURI = process.env.GATEWAY_TEST_ACTION_MONGO_URL;
const redisURI = process.env.READ_ONLY_BROWSER_TEST_REDIS_URL;
const origin = 'https://browser.fixture.invalid';
const host = new URL(origin).host;
const random = () => randomBytes(32).toString('base64url');
const principal = () => {
  const accountId = randomBytes(12).toString('hex'), installationId = randomUUID();
  return { owner: 'aimagic_' + accountId, accountId, installationId, sessionEpoch: installationId, product: 'flow' };
};
const csrfFrom = r => r.body.match(/name="csrf" value="([A-Za-z0-9_-]{43})"/)?.[1];
const cookieFrom = r => String(r.headers['set-cookie']).split(';')[0];
const getHeaders = cookie => ({ host, 'sec-fetch-site': 'none', ...(cookie && { cookie }) });
const postHeaders = cookie => ({ host, origin, 'sec-fetch-site': 'same-origin',
  'content-type': 'application/x-www-form-urlencoded', cookie });
const formBody = (action, email, csrf, otp = '') => new URLSearchParams({ action, email, otp, csrf }).toString();

describe('read-only browser authorization default denial', () => {
  it('rejects missing factory inputs and leaves unavailable route fail-closed', async () => {
    expect(await createReadOnlyConnectionBrowserAuth()).toBeNull();
    const app = Fastify({ disableRequestLogging: true });
    try {
      await app.register(browserAuthRoutes, { reviewOrigin: origin });
      expect((await app.inject({ url: BASE + '/' + random(), headers: getHeaders() })).statusCode).toBe(503);
    } finally { await app.close(); }
  });
  it('requires request-target logging disabled before mounting browser auth', async () => {
    const denied = vi.fn(async () => null);
    const app = Fastify({ disableRequestLogging: false });
    try {
      await app.register(browserAuthRoutes, { reviewOrigin: origin, browserAuth: {
        reviewOrigin: origin, get: denied, issue: denied, verify: denied, authorizeBrowser: denied,
      } });
      expect((await app.inject({ url: BASE + '/' + random(), headers: getHeaders() })).statusCode).toBe(503);
      expect(denied).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});

describe.skipIf(!mongoURI || !redisURI)('actual Mongo and Redis browser OTP route integration', () => {
  let mongo, db, name;
  const redisKeys = new Set();
  beforeAll(async () => {
    // Only the known disposable loopback fixtures; no ambient app credentials.
    expect(mongoURI).toBe('mongodb://127.0.0.1:37151/?replicaSet=qa14&directConnection=true');
    expect(redisURI).toBe('redis://127.0.0.1:37148/14');
    mongo = new MongoClient(mongoURI, { serverSelectionTimeoutMS: 5000 });
    await mongo.connect();
    expect(await mongo.db('admin').command({ hello: 1 })).toMatchObject({
      setName: 'qa14', isWritablePrimary: true, hosts: ['127.0.0.1:37151'],
    });
    name = 'aimagic_readonly_browser_fixture_' + randomBytes(14).toString('hex');
    db = mongo.db(name);
    await db.collection('fixture_marker').insertOne({ _id: name, purpose: 'synthetic-browser-otp' });
    shared.redis = new Redis(redisURI, { maxRetriesPerRequest: 1, retryStrategy: () => null });
    expect(await shared.redis.ping()).toBe('PONG');
  }, 15000);
  afterAll(async () => {
    if (db && /^aimagic_readonly_browser_fixture_[a-f0-9]{28}$/.test(name) &&
        await db.collection('fixture_marker').findOne({ _id: name, purpose: 'synthetic-browser-otp' }))
      await db.dropDatabase();
    await mongo?.close();
    // No flush/delete of any other fixture's Redis records.
    for (const key of redisKeys) await shared.redis.del(key);
    if (shared.redis) await shared.redis.quit();
    shared.redis = null;
  });

  async function fixture({ failMail = false, strictTls = false, captureLogs = false } = {}) {
    let clock = Date.now();
    const p = principal(), q = principal();
    const email = p.accountId + '@synthetic.invalid', otherEmail = q.accountId + '@synthetic.invalid';
    const handles = new Map(), users = new Map([
      [email, { _id: p.accountId, status: 'active', email }],
      [otherEmail, { _id: q.accountId, status: 'active', email: otherEmail }],
    ]), active = new Map([[p.accountId, p], [q.accountId, q]]);
    const now = () => clock;
    const newAttempt = (owner = p) => {
      const handle = random(), attemptId = randomUUID();
      const row = { principal: owner, attemptId, expiresAtMs: clock + 600_000 };
      handles.set(handle, row);
      return { handle, ...row };
    };
    const a = newAttempt();
    const sends = [], scopes = [];
    const auth = await createReadOnlyConnectionBrowserAuth({
      db, reviewOrigin: origin, now,
      lookupSetup: async handle => handles.get(handle) ?? null,
      currentPrincipal: async p => active.get(p.accountId) ?? null,
      // Inject only a fixture ingress predicate. A separate test proves
      // direct TLS is required in absence of this trusted dependency.
      ...(!strictTls && { verifyIngress: async request => request.headers.host === host }),
      lookupAccount: async (value, opt) => {
        expect(opt).toEqual({ authoritative: true });
        return users.get(value) ?? null;
      },
      generateOtp: () => '123456',
      storeOtp: async (email, otp, scope, opts) => {
        expect(scope).toMatch(/^readonly-connect-v1:[A-Za-z0-9_-]{43}$/);
        scopes.push(scope);
        redisKeys.add('otp:' + scope + ':' + email);
        redisKeys.add('otp_attempts:' + scope + ':' + email);
        return persistOtp(email, otp, scope, opts);
      },
      consumeOtp: verifyOtp,
      deliverEmail: async (to, template, values) => {
        sends.push({ to, template, ...values });
        if (failMail) throw Error('synthetic ambiguous delivery');
      },
    });
    expect(auth).toBeTruthy();
    let logs = '';
    const stream = new Writable({ write(chunk, _encoding, done) {
      if (captureLogs) logs += String(chunk);
      done();
    } });
    const app = Fastify({ disableRequestLogging: true, ...(captureLogs && { logger: { stream, level: 'info' } }) });
    // Prove the browser plugin parser does not change the parent setup parser.
    app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' },
      (_req, _raw, done) => done(null, { parent: true }));
    app.post('/parent-form', async req => req.body);
    await app.register(browserAuthRoutes, { reviewOrigin: origin, browserAuth: auth, now });
    const open = (attempt = a, cookie) => app.inject({
      url: BASE + '/' + attempt.handle, headers: getHeaders(cookie),
    });
    const post = (attempt, cookie, action, email, csrf, otp = '', headers = postHeaders(cookie)) =>
      app.inject({ url: BASE + '/' + attempt.handle, method: 'POST', headers,
        payload: formBody(action, email, csrf, otp) });
    const begin = async (attempt = a) => {
      const first = await open(attempt);
      expect(first.statusCode).toBe(200);
      return { cookie: cookieFrom(first), csrf: csrfFrom(first), first };
    };
    const issue = (browser, attempt = a) => post(attempt, browser.cookie, 'issue', email, browser.csrf);
    const verify = (browser, attempt = a, otp = '123456') => post(attempt, browser.cookie, 'verify', email, browser.csrf, otp);
    return { auth, app, p, q, email, otherEmail, a, active, users, handles, now,
      advance: n => { clock += n; }, newAttempt, open, post, begin, issue, verify, sends, scopes, getLogs: () => logs };
  }

  it('uses scoped one-use Redis OTP, rotates cookie, authorizes only exact attempt and native principal', async () => {
    const f = await fixture();
    try {
      const b = await f.begin();
      expect(b.first.headers['set-cookie']).toContain('; Secure; HttpOnly; SameSite=Strict; Path=/;');
      expect(b.first.headers['cache-control']).toBe('private, no-store');
      expect(b.first.headers['referrer-policy']).toBe('no-referrer');
      expect(b.first.body).not.toContain(f.email);
      expect((await f.app.inject({ url: '/parent-form', method: 'POST', headers: {
        'content-type': 'application/x-www-form-urlencoded',
      }, payload: 'nonce=x&csrf=y' })).json()).toEqual({ parent: true });
      const preauth = { headers: getHeaders(b.cookie), query: {} };
      expect(await f.auth.authorizeBrowser(preauth, { phase:'setup-get', principal:f.p,
        attemptId:f.a.attemptId, setupHandle:f.a.handle })).toBeNull();
      // A separate normal login OTP must not authorize or be consumed here.
      redisKeys.add('otp:' + f.email); redisKeys.add('otp_attempts:' + f.email);
      await persistOtp(f.email,'654321',undefined,{issuanceAccountId:f.p.accountId});
      const issued = await f.issue(b);
      expect(issued.statusCode).toBe(200);
      expect(issued.body).not.toContain('123456');
      expect(issued.body).not.toContain(f.email);
      expect(f.sends).toEqual([{ to: f.email, template: 'otp', otp: '123456' }]);
      expect((await f.verify(b, f.a, '654321')).statusCode).toBe(403);
      const verified = await f.verify(b);
      expect(verified.statusCode).toBe(303);
      expect(verified.headers.location).toBe('/v3/composio/project-verifier/setup/' + f.a.handle);
      const authenticated = cookieFrom(verified);
      expect(authenticated).not.toBe(b.cookie);
      expect((await f.verify(b)).statusCode).toBe(403);
      expect((await f.open(f.a, b.cookie)).statusCode).toBe(403);
      expect((await verifyOtp(f.email,'654321')).issuanceAccountId).toBe(f.p.accountId);
      const req = { headers: getHeaders(authenticated), query: {} };
      const exact = { phase: 'setup-get', principal:f.p, attemptId:f.a.attemptId, setupHandle:f.a.handle };
      const proof = await f.auth.authorizeBrowser(req, exact);
      expect(proof).toMatchObject({ principal: f.p, browserSessionRef: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        csrfToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
      expect(proof.csrfToken).not.toBe(b.csrf);
      expect(proof.browserSessionRef).not.toBe(authenticated.split('=')[1]);
      expect(await f.auth.authorizeBrowser(req,{...exact,principal:f.q})).toBeNull();
      expect(await f.auth.authorizeBrowser(req,{...exact,attemptId:randomUUID()})).toBeNull();
      expect(await f.auth.authorizeBrowser(req,{...exact,setupHandle:random()})).toBeNull();
      expect(await f.auth.authorizeBrowser(req,{...exact,phase:'review-action'})).toBeNull();
      expect(await f.auth.authorizeBrowser(req,{phase:'callback-get',principal:f.p,attemptId:f.a.attemptId})).toEqual(proof);
      const callback = { headers: postHeaders(authenticated), query: {} };
      expect(await f.auth.authorizeBrowser(callback,{phase:'callback-post',principal:f.p,attemptId:f.a.attemptId,csrf:random()})).toBeNull();
      expect(await f.auth.authorizeBrowser(callback,{phase:'callback-post',principal:f.p,attemptId:f.a.attemptId,csrf:proof.csrfToken})).toEqual(proof);
      f.active.delete(f.p.accountId);
      expect(await f.auth.authorizeBrowser(req,exact)).toBeNull();
    } finally { await f.app.close(); }
  });

  it('denies forwarded setup handles, wrong account, duplicate cookie, missing CSRF and untrusted request', async () => {
    const f = await fixture();
    try {
      const b = await f.begin();
      expect((await f.open()).statusCode).toBe(403);
      expect((await f.open(f.a, COOKIE + '=' + random())).statusCode).toBe(403);
      expect((await f.post(f.a, b.cookie, 'issue', f.otherEmail, b.csrf)).statusCode).toBe(403);
      expect((await f.post(f.a, b.cookie, 'issue', f.email, random())).statusCode).toBe(403);
      expect((await f.post(f.a, b.cookie + '; ' + b.cookie, 'issue', f.email,b.csrf)).statusCode).toBe(403);
      expect((await f.post(f.a, b.cookie,'issue',f.email,b.csrf,'',{
        ...postHeaders(b.cookie), origin:'https://attacker.invalid',
      })).statusCode).toBe(403);
      expect((await f.post(f.a, b.cookie,'issue',f.email,b.csrf,'',{
        ...postHeaders(b.cookie), authorization:'Bearer synthetic',
      })).statusCode).toBe(403);
      expect((await f.app.inject({ url: BASE+'/'+f.a.handle+'?x=1',headers:getHeaders(b.cookie) })).statusCode).toBe(403);
      expect(f.sends).toHaveLength(0);
      expect((await f.issue(b)).statusCode).toBe(200);
      expect(f.sends).toHaveLength(1);
      expect((await f.issue(b)).statusCode).toBe(403);
      f.users.set(f.email, { _id:f.q.accountId, status:'active', email:f.email });
      expect((await f.verify(b)).statusCode).toBe(403);
    } finally { await f.app.close(); }
  });

  it('concurrent sends are fenced, five wrong OTP guesses lock the attempt', async () => {
    const f = await fixture();
    try {
      const b = await f.begin();
      const results = await Promise.all([f.issue(b),f.issue(b),f.issue(b)]);
      expect(results.map(x=>x.statusCode).sort()).toEqual([200,403,403]);
      expect(f.sends).toHaveLength(1);
      for(let i=0;i<5;i++) expect((await f.verify(b,f.a,'000000')).statusCode).toBe(403);
      expect((await f.verify(b)).statusCode).toBe(403);
    } finally { await f.app.close(); }
  });

  it('bounds email sends per existing account across distinct attempts', async () => {
    const f = await fixture();
    try {
      const attempts = [f.a, f.newAttempt(), f.newAttempt(), f.newAttempt()];
      const outcomes = [];
      for (const a of attempts) {
        const b = await f.begin(a);
        outcomes.push((await f.issue(b,a)).statusCode);
      }
      expect(outcomes).toEqual([200,200,200,403]);
      expect(f.sends).toHaveLength(3);
      expect(new Set(f.scopes).size).toBe(3);
    } finally { await f.app.close(); }
  });

  it('never repeats uncertain email send and refuses expired attempt/browser proof', async () => {
    const f = await fixture({ failMail:true });
    try {
      const b = await f.begin();
      expect((await f.issue(b)).statusCode).toBe(403);
      expect((await f.issue(b)).statusCode).toBe(403);
      expect((await f.verify(b)).statusCode).toBe(403);
      expect(f.sends).toHaveLength(1);
      f.advance(600001);
      expect((await f.open(f.a,b.cookie)).statusCode).toBe(403);
    } finally { await f.app.close(); }
  });

  it('does not accept a preselected cookie and emits no raw browser OTP material in request logs', async () => {
    const f = await fixture({ captureLogs:true });
    try {
      const attackerChosen = COOKIE + '=' + random();
      const first = await f.open(f.a, attackerChosen);
      expect(first.statusCode).toBe(200);
      const b = { cookie:cookieFrom(first), csrf:csrfFrom(first) };
      expect(b.cookie).not.toBe(attackerChosen);
      expect((await f.open(f.a,attackerChosen)).statusCode).toBe(403);
      expect((await f.issue(b)).statusCode).toBe(200);
      const wrong = await f.verify(b,f.a,'000000');
      expect(wrong.statusCode).toBe(403);
      expect(wrong.body).toContain('Return to verification');
      const verified = await f.verify(b);
      expect(verified.statusCode).toBe(303);
      const cookie = cookieFrom(verified);
      const proof = { phase:'setup-get', principal:f.p, attemptId:f.a.attemptId, setupHandle:f.a.handle };
      expect(await f.auth.authorizeBrowser({headers:getHeaders(cookie),query:{}},proof)).toBeTruthy();
      f.advance(600001);
      expect(await f.auth.authorizeBrowser({headers:getHeaders(cookie),query:{}},proof)).toBeNull();
      const logs = f.getLogs();
      for (const sensitive of [f.email,f.a.handle,b.cookie.split('=')[1],cookie.split('=')[1],b.csrf,'123456']) {
        expect(logs).not.toContain(sensitive);
      }
    } finally { await f.app.close(); }
  });

  it('explicitly denies header-only proxy TLS by default', async () => {
    const f = await fixture({ strictTls:true });
    try {
      expect((await f.open()).statusCode).toBe(403);
      expect((await f.app.inject({ url:BASE+'/'+f.a.handle,headers:{
        ...getHeaders(),'x-forwarded-proto':'https','x-forwarded-host':host,
      } })).statusCode).toBe(403);
      expect(f.sends).toHaveLength(0);
    } finally { await f.app.close(); }
  });
});
