import { androidNavigationPlanEnabled } from '../gateway/androidNavigationPlan.js';
import { androidNextStepEnabled } from '../gateway/androidNextStep.js';
import { androidScreenHelpEnabled } from '../gateway/androidScreenHelp.js';
import { createOtpValue, persistOtp, verifyOtp } from '../auth/otp.js';
import { ADMIN_MOBILE_CLIENT, COATCARD_DESKTOP_CLIENT, FLOW_ANDROID_CLIENT, consumeAndroidBootstrap, createSession, invalidateSession, SESSION_CLIENTS } from '../auth/session.js';
import { mobileStaffRole } from '../auth/roles.js';
import { sendEmail } from '../services/email.js';
// Removed: import { otpTemplate } from '../services/emailTemplates.js';

import { notifyNewDeviceLogin, notifySessionInvalidated } from '../services/notifications.js';
import { authenticate } from '../auth/middleware.js';
import { credentialAccountId, isCanonicalAccountId } from '../auth/credentialIdentity.js';
import { getOrCreateUser, getUserForLogin, updatePreviousOtp } from '../db/users.js';
import { config } from '../config.js';
import { liveStageShadow } from '../gateway/liveStageShadow.js';
import { isEmailAllowed } from '../db/whitelist.js';
import { isRegistrationEnabled } from '../redis/systemConfig.js';
import { getRedis } from '../redis/client.js';
import { exchangeSupportGrant, revokeSupportSession } from '../auth/supportImpersonation.js';
import { recordAuditLog } from '../db/auditLog.js';
import jwt from 'jsonwebtoken';
import { createInstallationSession, logoutAccessSession, logoutInstallationSession, rotateInstallationSession, validateInstallationAccessToken } from '../auth/v2Session.js';


/**
 * Redis-backed throttle. Increments key and sets TTL on first hit.
 * Existing increment/expiry failures fail open; a TTL read failure never
 * reverses an already-denied decision.
 */
async function throttle(key, limit, windowSeconds, log) {
  try {
    const redis = getRedis();
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, windowSeconds);
    }
    if (count <= limit) return { allowed: true };
    try {
      const ttl = await redis.ttl(key);
      // Redis may report 0 for a remaining fraction of a second.
      if (Number.isInteger(ttl) && ttl >= 0 && ttl <= windowSeconds) {
        return { allowed: false, retryAfter: Math.max(1, ttl) };
      }
    } catch {
      // A denied request stays denied; do not invent a new window.
    }
    return { allowed: false };
  } catch {
    log?.warn('[auth] throttle redis error - failing open');
    return { allowed: true };
  }
}

async function authThrottlePreHandler(request, reply, scope, ipLimit, ipWindow, emailLimit, emailWindow) {
  const ip = request.ip || 'unknown';
  const email = (request.body?.email || '').toLowerCase();

  const ipWindowState = await throttle(`auth_throttle:${scope}:ip:${ip}`, ipLimit, ipWindow, request.log);
  if (!ipWindowState.allowed) {
    reply.status(429);
    if (ipWindowState.retryAfter !== undefined) reply.header('Retry-After', String(ipWindowState.retryAfter));
    return reply.send({ error: 'Too many requests from this IP. Please try again later.', code: 'RATE_LIMITED' });
  }

  if (email) {
    const emailWindowState = await throttle(`auth_throttle:${scope}:email:${email}`, emailLimit, emailWindow, request.log);
    if (!emailWindowState.allowed) {
      reply.status(429);
      if (emailWindowState.retryAfter !== undefined) reply.header('Retry-After', String(emailWindowState.retryAfter));
      return reply.send({ error: 'Too many requests for this email. Please try again later.', code: 'RATE_LIMITED' });
    }
  }
}

// Must be async: Fastify waits for a returned promise (or done()) before
// moving on. A sync 2-arg hook that passes would leave the request hanging.
async function requireWebBff(request, reply) {
  if (!config.webBffSharedSecret || request.headers['x-web-bff-secret'] !== config.webBffSharedSecret) {
    return reply.status(503).send({ error: 'Web session service is unavailable', code: 'UNAVAILABLE' });
  }
}

function signInFailure(error, reply) {
  if (error.message === 'SESSION_SUPERSEDED') {
    return reply.code(409).send({ error: 'Another device signed in', code: 'SESSION_SUPERSEDED' });
  }
  if (error.message === 'IDENTITY_REAUTH_REQUIRED') {
    return reply.code(401).send({ error: 'Sign in again with a fresh verification code to establish your account identity.', code: 'IDENTITY_REAUTH_REQUIRED' });
  }
  if (error.message === 'ACCOUNT_UNAVAILABLE') {
    return reply.code(403).send({ error: 'Account unavailable for installation sign-in. Sign in again.', code: 'ACCOUNT_UNAVAILABLE' });
  }
  return reply.code(503).send({ error: 'Sign-in temporarily unavailable', code: 'UNAVAILABLE' });
}

export async function authRoutes(fastify, { checkCoatcardLive = async () => false,
  stageShadow = config.gatewayDecisionShadowEnabled ? liveStageShadow : null } = {}) {
  const canCheckCoatcardLive = user => Boolean(user?.email && !user.impersonated &&
    !user.supportSession && user.sessionClient !== ADMIN_MOBILE_CLIENT && user.sessionVersion !== 'v2');

  // Unlike legacy read routes, this identity lease never accepts a query
  // token, an unbound session, a cached installation or support impersonation.
  fastify.get('/auth/v2/identity', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const header = request.headers.authorization;
    if(typeof header !== 'string' || !header.startsWith('Bearer ') ||
       !header.slice(7).trim() || Object.keys(request.query ?? {}).length) {
      return reply.code(401).send({ error: 'Verified installation identity unavailable', code: 'UNAUTHORIZED' });
    }
    const result = await validateInstallationAccessToken(header.slice(7), { requireVerifiedIdentity: true });
    if(!result.valid || !isCanonicalAccountId(result.verifiedAccountId) || result.verifiedAccountId !== result.accountId) {
      if(result.reason === 'auth_store_unavailable') return reply.code(503).send({error:'Authentication service is unavailable',code:'UNAVAILABLE'});
      return reply.code(401).send({error:'Verified installation identity unavailable',code:'UNAUTHORIZED'});
    }
    return {user:{email:result.email,role:result.role,plan:result.plan,accountId:result.verifiedAccountId},
      installation_id:result.installationId,product:result.product};
  });

  // Passive compatibility discovery: no account, policy or installation state is exposed.
  fastify.get('/auth/capabilities', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    // Advertise implemented wire contracts, never account eligibility or the running deploy SHA.
    return { otp: { coatcardScoped: true, ...(config.flowAndroidEnabled && { flowAndroidScoped: true }) }, desktop: { contractVersion: 1, nativeLiveEnrollment: true }, ...(config.flowAndroidEnabled && { android: { contractVersion: 1, nativeLiveEnrollment: true, ...(androidScreenHelpEnabled(config) && {screenHelpV1:true}), ...(androidNavigationPlanEnabled(config) && {navigationPlanV1:true}), ...(androidNextStepEnabled(config) && {nextStepV1:true}) } }) };
  });

  fastify.get('/auth/v2/coatcard/live/availability', { preHandler: [authenticate] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { available: canCheckCoatcardLive(request.user) && await checkCoatcardLive(request.user) };
  });


  fastify.post('/auth/v2/web/session', {
    preHandler: [authenticate, requireWebBff],
    schema: {
      body: {
        type: 'object', additionalProperties: false,
        properties: { version: { type: 'string', minLength: 1, maxLength: 100 } },
      },
    },
  }, async (request, reply) => {
    if(request.user?.impersonated || request.user?.supportSession) {
      return reply.code(403).send({ error: 'Support sessions cannot register installations', code: 'FORBIDDEN' });
    }
    let session;
    try {
      session = await createInstallationSession({
        accountEmail: request.user.email,
        expectedAccountId: request.user.verifiedAccountId ?? request.user.bootstrapAccountId ?? null,
        role: request.user.role,
        plan: request.user.plan,
        product: 'web',
        platform: 'web',
        version: request.body?.version ?? 'unknown',
      });
    } catch (error) {
      return signInFailure(error, reply);
    }
    return {
      access_token: session.accessToken,
      access_expires_in: session.accessExpiresIn,
      refresh_token: session.refreshToken,
      refresh_expires_at: session.refreshExpiresAt,
      user: session.user ?? { email: request.user.email, role: request.user.role, plan: request.user.plan },
    };
  });

  fastify.post('/auth/v2/web/refresh', {
    preHandler: requireWebBff,
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['refresh_token'],
        properties: { refresh_token: { type: 'string', minLength: 32, maxLength: 256 } },
      },
    },
  }, async (request, reply) => {
    const session = await rotateInstallationSession(request.body.refresh_token, { web: true });
    if (session.status !== 'rotated') {
      return reply.status(401).send({ error: session.status === 'replay' ? 'Refresh token replayed' : 'Invalid refresh token', code: 'UNAUTHORIZED' });
    }
    return {
      access_token: session.accessToken,
      access_expires_in: session.accessExpiresIn,
      refresh_token: session.refreshToken,
      refresh_expires_at: session.refreshExpiresAt,
      user: session.user,
    };
  });

  fastify.post('/auth/v2/web/logout', {
    preHandler: requireWebBff,
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['refresh_token'],
        properties: { refresh_token: { type: 'string', minLength: 32, maxLength: 256 } },
      },
    },
  }, async (request) => {
    await logoutInstallationSession(request.body.refresh_token, { web: true });
    return { logged_out: true };
  });

  // ── Native installation auth (flow, interview, dictation) ────────────────
  fastify.post('/auth/v2/installations/session', {
    preHandler: [authenticate],
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['product', 'platform', 'version'],
        properties: {
          product: { type: 'string', enum: ['flow', 'interview', 'dictation', 'coatcard', FLOW_ANDROID_CLIENT] },
          purpose: { type: 'string', enum: ['coatcard_live'] },
          platform: { type: 'string', enum: ['windows', 'macos', 'linux', 'android'] },
          version: { type: 'string', minLength: 1, maxLength: 100 },
          public_key: { type: 'string', minLength: 16, maxLength: 4096 },
        },
      },
    },
  }, async (request, reply) => {
    if (request.user?.impersonated || request.user?.supportSession) {
      return reply.status(403).send({ error: 'Support sessions cannot register installations', code: 'FORBIDDEN' });
    }
    const android = request.body.product === FLOW_ANDROID_CLIENT;
    if (android || request.user.sessionClient === FLOW_ANDROID_CLIENT) {
      if (!config.flowAndroidEnabled) return reply.code(503).send({ error: 'Android is unavailable', code: 'UNAVAILABLE' });
      if (!android || request.user.sessionClient !== FLOW_ANDROID_CLIENT || request.user.sessionVersion === 'v2' ||
          request.body.platform !== 'android' || request.body.purpose || !isCanonicalAccountId(request.user.bootstrapAccountId)) {
        return reply.code(403).send({ error: 'Fresh Android sign-in required', code: 'FORBIDDEN' });
      }
      try {
        if (!await consumeAndroidBootstrap(request.user.email, request.user.sessionId)) {
          return reply.code(401).send({ error: 'Sign in again with a fresh verification code.', code: 'IDENTITY_REAUTH_REQUIRED' });
        }
      } catch {
        return reply.code(503).send({ error: 'Sign-in temporarily unavailable', code: 'UNAVAILABLE' });
      }
    }
    const enrollForLive = request.body.purpose === 'coatcard_live';
    const observeEnrollment = successful => {
      try { if (enrollForLive) stageShadow?.observe(successful ? 'enrollment_ok' : 'enrollment_failed'); }
      catch { /* Never change enrollment based on telemetry. */ }
    };
    if (enrollForLive) {
      reply.header('Cache-Control', 'no-store');
      if (request.body.product !== 'coatcard') {
        return reply.code(400).send({ error: 'Invalid installation purpose', code: 'INVALID_REQUEST' });
      }
      if (!canCheckCoatcardLive(request.user)) {
        return reply.code(403).send({ error: 'Installation sign-in unavailable', code: 'FORBIDDEN' });
      }
      if (!await checkCoatcardLive(request.user)) {
        observeEnrollment(false);
        return reply.code(503).send({ error: 'Live voice temporarily unavailable', code: 'GATEWAY_UNAVAILABLE' });
      }
    }
    try {
      const session = await createInstallationSession({
        accountEmail: request.user.email,
        expectedAccountId: request.user.verifiedAccountId ?? request.user.bootstrapAccountId ?? null,
        role: request.user.role,
        plan: request.user.plan,
        product: request.body.product,
        platform: request.body.platform,
        version: request.body.version,
        publicKey: request.body.public_key ?? null,
      });
      await recordAuditLog({
        actorEmail: request.user.email,
        action: 'installation_login',
        meta: { product: request.body.product, platform: request.body.platform, installation_id: session.installation.installation_id },
      }).catch(() => {});
      observeEnrollment(true);
      return {
        installation_id: session.installation.installation_id,
        product: session.installation.product,
        superseded_installations: session.superseded,
        access_token: session.accessToken,
        access_expires_in: session.accessExpiresIn,
        refresh_token: session.refreshToken,
        refresh_expires_at: session.refreshExpiresAt,
        user: session.user ?? { email: request.user.email, role: request.user.role, plan: request.user.plan },
      };
    } catch (error) {
      observeEnrollment(false);
      return signInFailure(error, reply);
    }
  });

  fastify.post('/auth/v2/installations/refresh', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['refresh_token', 'installation_id'],
        properties: {
          refresh_token: { type: 'string', minLength: 32, maxLength: 256 },
          installation_id: { type: 'string', minLength: 8, maxLength: 128 },
        },
      },
    },
  }, async (request, reply) => {
    const session = await rotateInstallationSession(request.body.refresh_token, {
      web: false, installationId: request.body.installation_id,
    });
    if (session.status === 'installation_revoked') {
      return reply.status(401).send({ error: 'installation_revoked', code: 'UNAUTHORIZED' });
    }
    if (session.status === 'mismatch') {
      return reply.status(403).send({ error: 'Installation mismatch', code: 'FORBIDDEN' });
    }
    if (session.status !== 'rotated') {
      return reply.status(401).send({
        error: session.status === 'replay' ? 'Refresh token replayed' : 'Invalid refresh token',
        code: 'UNAUTHORIZED',
      });
    }
    return {
      installation_id: session.installation.installation_id,
      product: session.installation.product,
      access_token: session.accessToken,
      access_expires_in: session.accessExpiresIn,
      refresh_token: session.refreshToken,
      refresh_expires_at: session.refreshExpiresAt,
      user: session.user,
    };
  });

  fastify.post('/auth/v2/installations/logout', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['refresh_token'],
        properties: {
          refresh_token: { type: 'string', minLength: 32, maxLength: 256 },
          installation_id: { type: 'string', minLength: 8, maxLength: 128 },
        },
      },
    },
  }, async (request) => {
    await logoutInstallationSession(request.body.refresh_token, {
      web: false, installationId: request.body.installation_id,
    });
    return { logged_out: true };
  });

  fastify.post('/auth/impersonation/exchange', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['grant', 'tab_nonce'],
        properties: {
          grant: { type: 'string', minLength: 32, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' },
          tab_nonce: { type: 'string', minLength: 16, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' },
        },
      },
    },
  }, async (request, reply) => {
    const result = await exchangeSupportGrant({
      grant: request.body.grant,
      tabNonce: request.body.tab_nonce,
      origin: request.headers.origin,
    });
    if (!result) return reply.status(401).send({ error: 'Invalid or expired support grant', code: 'UNAUTHORIZED' });
    const { actorEmail, ...response } = result;
    await recordAuditLog({ actorEmail, action: 'impersonation_exchange', targetEmail: result.impersonating });
    return response;
  });
  fastify.post('/auth/impersonation/revoke', async (request, reply) => {
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith('Bearer ')) {
      return reply.status(401).send({ error: 'Missing support token', code: 'UNAUTHORIZED' });
    }
    let payload;
    try { payload = jwt.verify(authorization.slice(7), config.jwtSecret); } catch {
      return reply.status(401).send({ error: 'Invalid support token', code: 'UNAUTHORIZED' });
    }
    if (!payload.supportSession || !payload.jti) {
      return reply.status(403).send({ error: 'Not a support session', code: 'FORBIDDEN' });
    }
    await revokeSupportSession(payload.jti);
    await recordAuditLog({ actorEmail: payload.impersonator, action: 'impersonation_revoke', targetEmail: payload.email });
    return { revoked: true };
  });
  // ── Step 1: Request OTP ──────────────────────────────────────────────────
  fastify.post('/auth/login', {
    schema: {
      body: {
        type: 'object',
        required: ['email'],
        properties: {
          email: { type: 'string', format: 'email' },
          client: { type: 'string', enum: SESSION_CLIENTS },
        },
      },
    },
    preHandler: (request, reply) =>
      // 5 requests per IP per minute, 3 OTPs per email per 10 minutes
      authThrottlePreHandler(request, reply, 'login', 5, 60, 3, 600),
  }, async (request, reply) => {
    const { client } = request.body;
    const email = client === FLOW_ANDROID_CLIENT ? request.body.email.toLowerCase() : request.body.email;
    const mobile = client === ADMIN_MOBILE_CLIENT;
    const coatcard = client === COATCARD_DESKTOP_CLIENT;
    const android = client === FLOW_ANDROID_CLIENT;
    if (android && !config.flowAndroidEnabled) return reply.code(503).send({ error: "Android is unavailable", code: "UNAVAILABLE" });
    const otpScope = mobile || coatcard || android ? client : undefined;

    // Check if registration/login is enabled
    const registrationOn = await isRegistrationEnabled();
    if (!registrationOn) {
      reply.status(503);
      return { error: 'New sign-ins are temporarily disabled by the administrator.', code: 'REGISTRATION_DISABLED' };
    }

    let allowed;
    try {
      allowed = await isEmailAllowed(email);
    } catch {
      return reply.code(503).send({ error: 'Sign-in temporarily unavailable', code: 'UNAVAILABLE' });
    }
    if (!allowed) {
      reply.status(403);
      return { error: 'This email address is not authorised to access this service.', code: 'NOT_WHITELISTED' };
    }

    const existingUser = await getUserForLogin(email, {authoritative:true});
    if (mobile && !mobileStaffRole(existingUser?.email ?? email, existingUser, config.ownerEmail)) {
      return reply.code(403).send({ error: 'A staff account is required', code: 'FORBIDDEN' });
    }
    const isNewUser = !existingUser;

    // Previous-OTP fallback remains available to legacy reads, but an issued
    // code must be newly generated and must not equal a reusable previous code.
    let otp = createOtpValue();
    for (let i=0; i<8 && otp === existingUser?.previous_otp; i++) otp = createOtpValue();
    if (otp === existingUser?.previous_otp) return reply.code(503).send({error:'Sign-in temporarily unavailable',code:'UNAVAILABLE'});
    const issuanceAccountId = existingUser ? credentialAccountId(existingUser) : null;
    if (existingUser && !isCanonicalAccountId(issuanceAccountId)) return reply.code(503).send({error:'Sign-in temporarily unavailable',code:'UNAVAILABLE'});

    // Store a usable code before asking the mail service to accept delivery.
    let receipt;
    try {
      receipt = await persistOtp(email, otp, otpScope, {issuanceAccountId});
    } catch {
      fastify.log.error('[auth] OTP persistence unavailable; email not attempted');
      return reply.code(503).send({
        error: 'Sign-in temporarily unavailable; no email was sent', code: 'UNAVAILABLE',
        delivery_status: 'not_attempted',
      });
    }

    try {
      await sendEmail(email, 'otp', { otp });
    } catch {
      // A failed acknowledgment does not prove non-delivery. Do not delete
      // this or a newer code, and do not resend automatically.
      fastify.log.error('[auth] OTP email acceptance not confirmed');
      reply.status(502);
      return {
        error: 'Could not confirm the sign-in email. Check your inbox before requesting another code.',
        code: 'EMAIL_ERROR', delivery_status: 'unknown',
      };
    }

    const expiresAtMs = receipt.expiresAtMs;
    return {
      message: 'OTP email accepted for delivery.',
      expires_at: new Date(expiresAtMs).toISOString(),
      expires_in: Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000)),
      delivery_status: 'accepted',
      isNewUser,
      ...(client && { session_client: client }),
    };
  });

  // ── Step 2: Verify OTP → receive JWT ────────────────────────────────────
  fastify.post('/auth/verify', {
    schema: {
      body: {
        type: 'object',
        required: ['email', 'otp'],
        properties: {
          email: { type: 'string', format: 'email' },
          otp:   { type: 'string', minLength: 6, maxLength: 6, pattern: '^[0-9]{6}$' },
          referralCode: { type: 'string' },
          client: { type: 'string', enum: SESSION_CLIENTS },
        },
      },
    },
    preHandler: (request, reply) =>
      // 10 attempts per IP per minute, 10 attempts per email per 10 minutes
      authThrottlePreHandler(request, reply, 'verify', 10, 60, 10, 600),
  }, async (request, reply) => {
    const { otp, referralCode, client } = request.body;
    const mobile = client === ADMIN_MOBILE_CLIENT;
    const coatcard = client === COATCARD_DESKTOP_CLIENT;
    const android = client === FLOW_ANDROID_CLIENT;
    if (android && !config.flowAndroidEnabled) return reply.code(503).send({ error: "Android is unavailable", code: "UNAVAILABLE" });
    const otpScope = mobile || coatcard || android ? client : undefined;
    const email = mobile || android ? request.body.email.toLowerCase() : request.body.email;
    let result;
    try {
      result = otpScope ? await verifyOtp(email, otp, otpScope) : await verifyOtp(email, otp);
    } catch {
      return reply.code(503).send({ error: 'Sign-in verification is temporarily unavailable', code: 'UNAVAILABLE' });
    }
    let authResult = result;

    // If OTP is invalid, check if user has previous OTP enabled and it matches
    // Guard against too_many_attempts lockout bypass
    if (!otpScope && !authResult.valid && result.reason !== 'too_many_attempts') {
      const user = await getUserForLogin(email);
      if (user?.allow_previous_otp && user.previous_otp === otp) {
        const now = new Date();
        const expiry = user.previous_otp_expires_at ? new Date(user.previous_otp_expires_at) : null;
        
        if (expiry && expiry > now) {
          authResult = { valid: true, isPrevious: true };
        }
      }
    }

    if (!authResult.valid) {
      reply.status(401);
      return { error: authResult.reason, code: 'OTP_INVALID' };
    }

    if (mobile && !mobileStaffRole(email, await getUserForLogin(email), config.ownerEmail)) {
      return reply.code(403).send({ error: 'A staff account is required', code: 'FORBIDDEN' });
    }

    // Upsert user document — creates with role:'user' if first login
    const issuanceAccountId = !authResult.isPrevious && (authResult.issuanceAccountId === null || isCanonicalAccountId(authResult.issuanceAccountId)) ? authResult.issuanceAccountId : undefined;
    if (android && issuanceAccountId === undefined) return reply.code(401).send({ error: "Sign in again with a fresh verification code.", code: "IDENTITY_REAUTH_REQUIRED" });
    const userDoc = await getOrCreateUser(email, referralCode, { includeAccountId:true, ...(issuanceAccountId !== undefined ? {issuanceAccountId} : {}) });
    if (!userDoc || (isCanonicalAccountId(issuanceAccountId) && credentialAccountId(userDoc) !== issuanceAccountId)) {
      if (issuanceAccountId !== undefined) return reply.code(401).send({error:'Sign in again with a fresh verification code.',code:'IDENTITY_REAUTH_REQUIRED'});
      return reply.code(503).send({ error: 'Sign-in temporarily unavailable', code: 'UNAVAILABLE' });
    }
    if (userDoc.status === 'blocked') return reply.code(403).send({ error: 'Account blocked', code: 'ACCOUNT_BLOCKED' });
    const accountEmail = userDoc.email;

    // If they logged in with a FRESH OTP, update their previous_otp for next time
    if (!otpScope && issuanceAccountId !== undefined && userDoc._id != null) {
      await updatePreviousOtp(accountEmail, otp, {accountId:userDoc._id});
    }

    const role = mobile ? mobileStaffRole(accountEmail, userDoc, config.ownerEmail) : userDoc?.role ?? 'user';
    if (!role) return reply.code(403).send({ error: 'A staff account is required', code: 'FORBIDDEN' });

    // Create new session. The limit (1 for user, 3 for admin/owner) applies per client app.
    const accountId = credentialAccountId(userDoc);
    if (issuanceAccountId !== undefined) {
      const current = await getUserForLogin(accountEmail, {authoritative:true});
      if (!isCanonicalAccountId(accountId) || credentialAccountId(current) !== accountId || current?.status === 'blocked') {
        return reply.code(401).send({error:'Sign in again with a fresh verification code.',code:'IDENTITY_REAUTH_REQUIRED'});
      }
    }
    const { token, wasSuperseded } = await createSession(accountEmail, role, userDoc.plan ?? 'free', client ?? null, ...(issuanceAccountId !== undefined && isCanonicalAccountId(accountId)?[{accountId}]:[]));

    if (wasSuperseded) {
      notifySessionInvalidated(accountEmail);
    } else {
      notifyNewDeviceLogin(accountEmail);
    }

    return {
      token,
      ...(coatcard || android ? { session_client: client } : {}),
      message: wasSuperseded
        ? 'Logged in. Your oldest session on another device has been invalidated.'
        : 'Logged in successfully.',
    };
  });

  fastify.post('/auth/logout', {
    preHandler: authenticate,
  }, async (request) => {
    // Only invalidate THIS session ID (this device), not all of them
    if (request.user.sessionVersion === 'v2') await logoutAccessSession(request.user);
    else await invalidateSession(request.user.email, request.user.sessionId, request.user.sessionClient);
    return { message: 'Logged out successfully.' };
  });

  // ── Me (current user info) ────────────────────────────────────────────────
  fastify.get('/auth/me', {
    preHandler: authenticate,
  }, async (request) => {
    return { email: request.user.email, role: request.user.role };
  });
}
