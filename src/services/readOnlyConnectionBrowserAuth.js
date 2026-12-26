import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createOtpValue, persistOtp, verifyOtp } from '../auth/otp.js';
import { getUserForLogin } from '../db/users.js';
import { sendEmail } from './email.js';
import { exactCallbackOrigin, validConnectionPrincipal } from '../routes/composioConnectionAttempts.js';

export const READ_ONLY_BROWSER_AUTH_PATH = '/v3/composio/project-verifier/browser-auth';
export const READ_ONLY_BROWSER_AUTH_COOKIE = '__Host-aimagic-readonly-connection';
const SETUP_PATH = '/v3/composio/project-verifier/setup/';
const TTL = 10 * 60_000;
const READ = { readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 5000 };
const WRITE = { writeConcern: { w: 'majority' }, timeoutMS: 5000 };
const KEYS = ['owner', 'accountId', 'installationId', 'sessionEpoch', 'product'];
const token = () => randomBytes(32).toString('base64url');
const isToken = v => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v) &&
  Buffer.from(v, 'base64url').toString('base64url') === v;
const isId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(v);
const exact = (v, keys) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const principal = p => exact(p, KEYS) && validConnectionPrincipal(p) && p.product === 'flow';
const samePrincipal = (a, b) => principal(a) && principal(b) && KEYS.every(k => a[k] === b[k]);
const hash = (domain, v) => createHash('sha256').update(domain + '\0' + v).digest('hex');
const derive = (cookie, domain, attemptId) => createHmac('sha256', Buffer.from(cookie, 'base64url'))
  .update('aimagic-readonly-browser-v1\0' + domain + '\0' + attemptId).digest('base64url');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const rowId = id => hash('readonly-attempt-v1', id);
const browserHash = (cookie, id) => derive(cookie, 'cookie', id);
const csrfValue = (cookie, id) => derive(cookie, 'csrf', id);
const otpScope = (cookie, id) => 'readonly-connect-v1:' + derive(cookie, 'otp', id);
const emailValue = v => typeof v === 'string' && v.length <= 254 && v.isWellFormed() &&
  !/[\x00-\x1f\x7f]/.test(v) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()) ? v.trim().toLowerCase() : null;

function cookieValue(request) {
  const raw = request.headers?.cookie;
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  const matches = raw.split(';').map(x => x.trim()).filter(x =>
    x.split('=')[0] === READ_ONLY_BROWSER_AUTH_COOKIE);
  if (matches.length !== 1) return null;
  const value = matches[0].slice(READ_ONLY_BROWSER_AUTH_COOKIE.length + 1);
  return isToken(value) ? value : null;
}

function defaultTls(request, origin) {
  return request.raw?.socket?.encrypted === true && request.protocol === 'https' &&
    !['forwarded', 'x-forwarded-host', 'x-forwarded-proto'].some(k => Object.hasOwn(request.headers ?? {}, k)) &&
    request.headers?.host === new URL(origin).host;
}

function validSetup(s, now) {
  return exact(s, ['principal', 'attemptId', 'expiresAtMs']) && principal(s.principal) &&
    isId(s.attemptId) && Number.isSafeInteger(s.expiresAtMs) &&
    now < s.expiresAtMs && s.expiresAtMs <= now + TTL;
}

function live(row, now) {
  return row && principal(row.principal) && isId(row.attemptId) &&
    row._id === rowId(row.attemptId) && row.expiresAt instanceof Date &&
    now < row.expiresAt.getTime() && isToken(row.browserHash) &&
    typeof row.setupHash === 'string' && /^[0-9a-f]{64}$/.test(row.setupHash);
}

/**
 * Email-confirmed browser session scoped only to one native read-only
 * connection attempt. Never a normal login JWT, independent action approval,
 * or authority to call a provider. The caller separately verifies the
 * provider callback and consumes the connection attempt once.
 *
 * verifyIngress, when supplied, must be the same independently verified
 * ingress predicate used by the production connection routes. No header-only
 * TLS fallback is implemented here.
 */
export async function createReadOnlyConnectionBrowserAuth({
  db, reviewOrigin, lookupSetup, currentPrincipal, verifyIngress,
  now = Date.now, lookupAccount = getUserForLogin,
  generateOtp = createOtpValue, storeOtp = persistOtp, consumeOtp = verifyOtp,
  deliverEmail = sendEmail,
} = {}) {
  const origin = exactCallbackOrigin(reviewOrigin);
  if (!origin || typeof db?.collection !== 'function' ||
      ![lookupSetup, currentPrincipal, now, lookupAccount, generateOtp, storeOtp, consumeOtp, deliverEmail]
        .every(fn => typeof fn === 'function') ||
      (verifyIngress !== undefined && typeof verifyIngress !== 'function')) return null;
  const sessions = db.collection('readonly_connection_browser_sessions');
  const limits = db.collection('readonly_connection_browser_otp_limits');
  try {
    await sessions.createIndex({ expiresAt: 1 }, { name: 'purge_expired_browser_sessions', expireAfterSeconds: 0, ...WRITE });
    await limits.createIndex({ expiresAt: 1 }, { name: 'purge_expired_email_limits', expireAfterSeconds: 0, ...WRITE });
  } catch { return null; }

  const current = async p => samePrincipal(p, await currentPrincipal(p));

  async function requestAllowed(request, post) {
    const h = request?.headers;
    if (!h || h.authorization !== undefined || h.host !== new URL(origin).host ||
        Object.keys(request.query ?? {}).length) return false;
    if (h['sec-fetch-site'] !== undefined &&
      h['sec-fetch-site'] !== 'same-origin' && (post || h['sec-fetch-site'] !== 'none')) return false;
    if (post && h.origin !== origin) return false;
    return (verifyIngress ? await verifyIngress(request) : defaultTls(request, origin)) === true;
  }

  async function setup(handle) {
    if (!isToken(handle)) return null;
    const s = await lookupSetup(handle);
    return validSetup(s, now()) && await current(s.principal) ? s : null;
  }

  async function rowFor(s, handle, cookie) {
    if (!s || !isToken(cookie)) return null;
    const row = await sessions.findOne({ _id: rowId(s.attemptId) }, READ);
    return live(row, now()) && samePrincipal(row.principal, s.principal) &&
      row.expiresAt.getTime() <= s.expiresAtMs &&
      equal(row.setupHash, hash('readonly-setup-v1', handle)) &&
      equal(row.browserHash, browserHash(cookie, s.attemptId)) ? row : null;
  }

  // Match the entered email to the original existing immutable account, not
  // an account inferred from a browser email alias or a newly registered user.
  async function accountFor(p, email) {
    const normalized = emailValue(email);
    if (!normalized) return null;
    const u = await lookupAccount(normalized, { authoritative: true });
    return u && u.status === 'active' && !u.deleted_at &&
      String(u._id) === p.accountId && emailValue(u.email) === normalized ? u : null;
  }

  // Account-wide cap survives browser reloads and new native attempts. The
  // fixed ten-minute bucket allows at most three code sends in that bucket.
  async function allowEmail(p) {
    const window = Math.floor(now() / TTL);
    const _id = hash('readonly-rate-v1', p.accountId + ':' + window);
    try {
      const r = await limits.updateOne({ _id, count: { $lt: 3 } }, {
        $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((window + 2) * TTL) },
      }, { ...WRITE, upsert: true });
      return r.modifiedCount === 1 || r.upsertedCount === 1;
    } catch { return false; } // includes duplicate key (limit reached)
  }

  async function get(request, handle) {
    try {
      if (!await requestAllowed(request, false)) return null;
      const s = await setup(handle);
      if (!s) return null;
      const existing = await sessions.findOne({ _id: rowId(s.attemptId) }, READ);
      let cookie = cookieValue(request);
      let setCookie;
      let row;
      if (existing) {
        row = await rowFor(s, handle, cookie);
      } else {
        // An incoming cookie can never choose the initial session secret.
        cookie = token();
        row = {
          _id: rowId(s.attemptId), attemptId: s.attemptId, principal: { ...s.principal },
          setupHash: hash('readonly-setup-v1', handle),
          browserHash: browserHash(cookie, s.attemptId),
          state: 'pending', issueAttempts: 0, expiresAt: new Date(s.expiresAtMs),
        };
        await sessions.insertOne(row, WRITE);
        setCookie = cookie;
      }
      if (!row || !['pending', 'issued', 'verified'].includes(row.state) ||
          !live(row, now()) || !await current(row.principal)) return null;
      if (row.state === 'issued' && !(row.otpExpiresAt instanceof Date && now() < row.otpExpiresAt.getTime())) return null;
      return {
        state: row.state, csrf: csrfValue(cookie, row.attemptId),
        ...(setCookie && { setCookie, expiresAtMs: row.expiresAt.getTime() }),
      };
    } catch { return null; }
  }

  async function issue(request, handle, { email, csrf } = {}) {
    try {
      if (!await requestAllowed(request, true)) return null;
      const s = await setup(handle), cookie = cookieValue(request);
      const row = await rowFor(s, handle, cookie);
      if (!row || row.state !== 'pending' || !equal(csrf, csrfValue(cookie, row.attemptId))) return null;
      // Bound invalid email attempts too; no additional send after an
      // uncertain delivery. Multiple concurrent requests cannot issue twice.
      const filter = { _id: row._id, state: 'pending', browserHash: row.browserHash, expiresAt: { $gt: new Date(now()) } };
      const admitted = await sessions.updateOne({ ...filter, issueAttempts: { $lt: 5 } },
        { $inc: { issueAttempts: 1 } }, WRITE);
      if (admitted.modifiedCount !== 1) return null;
      const user = await accountFor(row.principal, email);
      if (!user || !await current(row.principal)) return null;
      const claimed = await sessions.updateOne(filter, { $set: { state: 'issuing' } }, WRITE);
      if (claimed.modifiedCount !== 1 || !await allowEmail(row.principal)) return null;
      if (!await current(row.principal) || !await accountFor(row.principal, email)) return null;
      const otp = generateOtp();
      if (!/^[0-9]{6}$/.test(otp)) return null;
      const receipt = await storeOtp(user.email, otp, otpScope(cookie, row.attemptId),
        { issuanceAccountId: row.principal.accountId });
      const expiresAtMs = Math.min(receipt?.expiresAtMs ?? 0, row.expiresAt.getTime());
      if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= now() ||
          !await current(row.principal) || !await accountFor(row.principal, email)) return null;
      // The existing mail adapter must positively accept the send. Ambiguous
      // send results leave the one-use attempt fenced in issuing state.
      await deliverEmail(user.email, 'otp', { otp });
      const saved = await sessions.updateOne({
        ...filter, state: 'issuing', expiresAt: { $gt: new Date(now()) },
      }, { $set: {
        state: 'issued', otpExpiresAt: new Date(expiresAtMs),
        emailBinding: derive(cookie, 'email:' + emailValue(user.email), row.attemptId),
      } }, WRITE);
      if (saved.modifiedCount !== 1 || !await current(row.principal) || now() >= expiresAtMs) return null;
      return { state: 'issued', csrf: csrfValue(cookie, row.attemptId) };
    } catch { return null; }
  }

  async function verify(request, handle, { email, otp, csrf } = {}) {
    try {
      if (!await requestAllowed(request, true) || typeof otp !== 'string' || !/^[0-9]{6}$/.test(otp)) return null;
      const s = await setup(handle), cookie = cookieValue(request);
      const row = await rowFor(s, handle, cookie);
      if (!row || row.state !== 'issued' || !(row.otpExpiresAt instanceof Date) ||
          now() >= row.otpExpiresAt.getTime() || !equal(csrf, csrfValue(cookie, row.attemptId))) return null;
      const user = await accountFor(row.principal, email);
      if (!user || !equal(row.emailBinding, derive(cookie, 'email:' + emailValue(user.email), row.attemptId)) ||
          !await current(row.principal)) return null;
      // Existing Redis helper atomically consumes the OTP and bounds wrong
      // attempts. Even a legacy success without issuance binding is denied.
      const checked = await consumeOtp(user.email, otp, otpScope(cookie, row.attemptId));
      if (checked?.valid !== true || checked.issuanceAccountId !== row.principal.accountId ||
          !await current(row.principal) || !await accountFor(row.principal, email)) return null;
      const replacement = token(); // rotate pre-authentication cookie on success
      const saved = await sessions.updateOne({
        _id: row._id, state: 'issued', browserHash: row.browserHash,
        otpExpiresAt: { $gt: new Date(now()) }, expiresAt: { $gt: new Date(now()) },
      }, {
        $set: { state: 'verified', browserHash: browserHash(replacement, row.attemptId), verifiedAt: new Date(now()) },
        $unset: { otpExpiresAt: '', emailBinding: '' },
      }, WRITE);
      if (saved.modifiedCount !== 1 || !await current(row.principal) || !live(row, now())) return null;
      return { state: 'verified', setCookie: replacement, expiresAtMs: row.expiresAt.getTime() };
    } catch { return null; }
  }

  async function authorizeBrowser(request, { phase, principal: expected, attemptId, setupHandle, csrf } = {}) {
    try {
      const setupPhase = phase === 'setup-get' || phase === 'setup-post';
      const post = phase === 'setup-post' || phase === 'callback-post';
      if (!['setup-get', 'setup-post', 'callback-get', 'callback-post'].includes(phase) ||
          !principal(expected) || !isId(attemptId) || !await requestAllowed(request, post) ||
          !await current(expected)) return null;
      const cookie = cookieValue(request);
      if (!cookie || (setupPhase && !isToken(setupHandle))) return null;
      const proof = await sessions.findOne({ _id: rowId(attemptId), state: 'verified' }, READ);
      if (!live(proof, now()) || proof.attemptId !== attemptId ||
          !samePrincipal(proof.principal, expected) ||
          !equal(proof.browserHash, browserHash(cookie, attemptId)) ||
          (setupPhase && !equal(proof.setupHash, hash('readonly-setup-v1', setupHandle)))) return null;
      const expectedCsrf = csrfValue(cookie, attemptId);
      if (post && !equal(csrf, expectedCsrf) || !await current(expected)) return null;
      return {
        principal: { ...expected },
        browserSessionRef: derive(cookie, 'session-ref', attemptId),
        csrfToken: expectedCsrf,
      };
    } catch { return null; }
  }

  return Object.freeze({ reviewOrigin: origin, get, issue, verify, authorizeBrowser });
}

const HEADERS = Object.freeze({
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
});
const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  .replaceAll('"','&#34;').replaceAll("'",'&#39;');
const denied = reply => reply.code(403).send({ state: 'unavailable' });
const unavailable = reply => reply.code(503).send({ state: 'unavailable' });
function setCookie(reply, value, expiry, now) {
  const maxAge = Math.floor((expiry - now()) / 1000);
  if (!isToken(value) || maxAge < 1 || maxAge > TTL / 1000) return false;
  reply.header('Set-Cookie', READ_ONLY_BROWSER_AUTH_COOKIE + '=' + value +
    '; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + maxAge);
  return true;
}
const redirect = (reply, path) => reply.code(303).header('Location', path).send();
function retryPage(reply, handle) {
  return reply.code(403).type('text/html; charset=utf-8').send(
    '<!doctype html><html lang="en"><meta charset="utf-8"><title>AiMagic app connection</title>' +
    '<main><h1>Connection verification not confirmed</h1><p>Check your details and try again, or restart this connection from AiMagic.</p>' +
    '<a href="' + READ_ONLY_BROWSER_AUTH_PATH + '/' + escape(handle) + '">Return to verification</a></main></html>');
}
function form(reply, handle, csrf, verifying) {
  const message = verifying
    ? 'Enter the code sent to your existing AiMagic account. This code only confirms this app connection.'
    : 'Enter the email of your existing AiMagic account to receive a connection verification code.';
  return reply.type('text/html; charset=utf-8').send(
    '<!doctype html><html lang="en"><meta charset="utf-8"><title>AiMagic app connection</title>' +
    '<main><h1>Verify your AiMagic account</h1><p>' + escape(message) + '</p>' +
    '<form method="post" action="' + READ_ONLY_BROWSER_AUTH_PATH + '/' + escape(handle) + '">' +
    '<input type="hidden" name="action" value="' + (verifying ? 'verify' : 'issue') + '">' +
    '<input type="hidden" name="csrf" value="' + escape(csrf) + '">' +
    '<label>AiMagic email <input type="email" name="email" required maxlength="254" autocomplete="email"></label>' +
    (verifying ? '<label>Verification code <input name="otp" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>'
      : '<input type="hidden" name="otp" value="">') +
    '<button type="submit">' + (verifying ? 'Verify and continue' : 'Send verification code') +
    '</button></form><p>No connected-app action is approved by this verification.</p></main></html>');
}

/** Register as an encapsulated sibling plugin of the production project
 * verifier. Its parser is private; the callback/setup parser stays unchanged.
 * No app credential, OTP, email, cookie, or session_uri is returned or logged.
 */
export async function browserAuthRoutes(fastify, { browserAuth, reviewOrigin, now = Date.now } = {}) {
  const active = fastify.initialConfig.disableRequestLogging === true &&
    exactCallbackOrigin(reviewOrigin) === reviewOrigin && browserAuth?.reviewOrigin === reviewOrigin &&
    ['get', 'issue', 'verify', 'authorizeBrowser'].every(k => typeof browserAuth[k] === 'function');
  if (fastify.hasContentTypeParser('application/x-www-form-urlencoded')) {
    fastify.removeContentTypeParser('application/x-www-form-urlencoded');
  }
  fastify.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 1024 },
    (_request, raw, done) => {
      try {
        const p = new URLSearchParams(raw), keys = ['action','email','otp','csrf'];
        if ([...p.keys()].length !== keys.length || !keys.every(k => p.getAll(k).length === 1))
          return done(Object.assign(Error('Invalid form'), { statusCode: 400 }));
        done(null, Object.fromEntries(keys.map(k => [k, p.get(k)])));
      } catch { done(Object.assign(Error('Invalid form'), { statusCode: 400 })); }
    });
  fastify.setErrorHandler((_error, _request, reply) => unavailable(reply));
  fastify.addHook('onRequest', async (_request, reply) => {
    for (const [k,v] of Object.entries(HEADERS)) reply.header(k,v);
    if (!active) return unavailable(reply);
  });
  const route = { logLevel: 'silent', bodyLimit: 1024 };
  fastify.get(READ_ONLY_BROWSER_AUTH_PATH + '/:handle', route, async (request, reply) => {
    const handle = request.params.handle;
    if (!isToken(handle)) return denied(reply);
    const r = await browserAuth.get(request, handle);
    if (!r) return denied(reply);
    if (r.setCookie && !setCookie(reply, r.setCookie, r.expiresAtMs, now)) return unavailable(reply);
    if (r.state === 'verified') return redirect(reply, SETUP_PATH + handle);
    return form(reply, handle, r.csrf, r.state === 'issued');
  });
  fastify.post(READ_ONLY_BROWSER_AUTH_PATH + '/:handle', route, async (request, reply) => {
    const handle = request.params.handle, body = request.body;
    if (!isToken(handle) || !exact(body, ['action','email','otp','csrf']) ||
        !Object.values(body).every(v => typeof v === 'string') || !isToken(body.csrf)) return denied(reply);
    if (body.action === 'issue' && body.otp === '') {
      const r = await browserAuth.issue(request, handle, body);
      if (!r || r.state !== 'issued') return retryPage(reply, handle);
      return form(reply, handle, r.csrf, true);
    }
    if (body.action === 'verify') {
      const r = await browserAuth.verify(request, handle, body);
      if (!r || r.state !== 'verified' || !setCookie(reply, r.setCookie, r.expiresAtMs, now)) return retryPage(reply, handle);
      return redirect(reply, SETUP_PATH + handle);
    }
    return denied(reply);
  });
}
