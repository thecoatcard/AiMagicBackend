import { createHash } from 'node:crypto';
import { ADMIN_MOBILE_CLIENT, FLOW_ANDROID_CLIENT, validateSession } from './session.js';
import { mobileStaffRole } from './roles.js';
import { getPublicUser, getUser } from '../db/users.js';
import { config } from '../config.js';
import jwt from 'jsonwebtoken';
import { isSupportActorBindingActive, isSupportSessionActive } from './supportImpersonation.js';
import { validateInstallationAccessToken } from './v2Session.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Fastify preHandler hook — validates Bearer JWT on all /v1/* routes.
 * Attaches { email, sessionId, role, impersonated? } to request.user on success.
 * Also checks that the user's account is not blocked.
 *
 * Both owner support flows require an active owner binding and support-session
 * marker. Older unbound tokens cannot be renewed or used to read records.
 */
export async function authenticate(request, reply) {
  const path = request.routeOptions?.url ?? request.url;
  const isAiRoute = path?.startsWith('/v1/ai/')||path==='/v2/ai/recovery/status';
  const isEnrollment = path === '/auth/v2/installations/session' || path === '/auth/v2/web/session';
  if ((isAiRoute || config.legacyQueryTokenDisabled) && Object.hasOwn(request.query ?? {}, 'token')) {
    return reply.status(401).send({
      error: isAiRoute ? 'Query tokens are not accepted on AI routes' : 'Query tokens are disabled',
      code: 'UNAUTHORIZED',
    });
  }

  let token = null;
  let tokenFromQuery = false;
  const authHeader = request.headers['authorization'];

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7);
  } else if (request.query?.token) {
    token = request.query.token;
    tokenFromQuery = true;
  }

  if (!token) {
    return reply.status(401).send({ error: 'Missing or malformed Authorization header', code: 'UNAUTHORIZED' });
  }

  // ── Fast path: check if this is an impersonation token ───────────────────
  let rawPayload;
  try {
    rawPayload = jwt.verify(token, config.jwtSecret);
  } catch (err) {
    return reply.status(401).send({
      error: err.name === 'TokenExpiredError' ? 'token_expired' : 'invalid_token',
      code: 'UNAUTHORIZED',
    });
  }

  if (isAiRoute && rawPayload.impersonated) {
    return reply.status(403).send({ error: 'Support sessions cannot use AI', code: 'FORBIDDEN' });
  }
  if (rawPayload.client === ADMIN_MOBILE_CLIENT &&
      (isAiRoute || path === '/auth/v2/installations/session' || path === '/auth/v2/web/session')) {
    return reply.status(403).send({ error: 'Staff mobile sessions cannot use the AI gateway', code: 'FORBIDDEN' });
  }

  const androidBootstrap = rawPayload.client === FLOW_ANDROID_CLIENT;
  const androidAccess = rawPayload.typ === 'gateway_access_v2' && rawPayload.product === FLOW_ANDROID_CLIENT;
  if (androidBootstrap || androidAccess) {
    const allowed = androidBootstrap
      ? request.method === 'POST' && ['/auth/v2/installations/session', '/auth/logout'].includes(path)
      : (request.method === 'GET' && ['/v1/ai/models', '/v1/ai/status', '/v1/ai/usage', '/v1/ai/usage/events', '/v1/ai/requests/:requestId', '/auth/me'].includes(path)) ||
        (request.method === 'POST' && ['/v1/ai/generate', '/v1/ai/live/sessions', '/auth/logout'].includes(path)) ||
        (request.method === 'DELETE' && path === '/v1/ai/live/sessions/:sessionId');
    if (tokenFromQuery || rawPayload.impersonated || rawPayload.supportSession || !allowed) {
      return reply.status(403).send({ error: 'Android session is not permitted on this route', code: 'FORBIDDEN' });
    }
    if (!config.flowAndroidEnabled && path !== '/auth/logout') {
      return reply.status(503).send({ error: 'Android is unavailable', code: 'UNAVAILABLE' });
    }
  }
  if (rawPayload.typ === 'gateway_access_v2') {
    const result = await validateInstallationAccessToken(token, isEnrollment || androidAccess ? { requireVerifiedIdentity: true } : undefined);
    if (!result.valid) {
      if (result.reason === 'auth_store_unavailable') {
        return reply.status(503).send({ error: 'Authentication service is unavailable', code: 'UNAVAILABLE' });
      }
      return reply.status(401).send({ error: result.reason, code: 'UNAUTHORIZED' });
    }
    request.user = {
      email: result.email,
      role: result.role,
      plan: result.plan,
      product: result.product,
      installationId: result.installationId,
      ...(result.accountId && { accountId: result.accountId }),
      ...(result.verifiedAccountId && { verifiedAccountId: result.verifiedAccountId }),
      sessionVersion: 'v2',
    };
    return;
  }

  if (rawPayload.impersonated) {
    if (tokenFromQuery) {
      return reply.status(403).send({ error: 'Support tokens cannot be used in URLs', code: 'FORBIDDEN' });
    }
    // Block mutating actions for impersonated sessions
    if (MUTATING_METHODS.has(request.method)) {
      return reply.status(403).send({ error: 'Impersonated sessions are read-only', code: 'IMPERSONATION_READ_ONLY' });
    }
    if (rawPayload.supportSession !== true) {
      return reply.status(401).send({ error: 'Support session must be reissued', code: 'UNAUTHORIZED' });
    }
    let effectiveRole;
    {
      // Each read rechecks both accounts, the owner's binding, and the tab marker.
      let actor, target, active, supportActive;
      try {
        [actor, target, active, supportActive] = await Promise.all([
          getUser(rawPayload.impersonator),
          getUser(rawPayload.email),
          isSupportActorBindingActive(rawPayload.impersonator, rawPayload.impersonatorSessionId, rawPayload.impersonatorBinding),
          isSupportSessionActive(rawPayload.jti),
        ]);
      } catch {
        return reply.status(503).send({ error: 'Support authorization service is unavailable', code: 'UNAVAILABLE' });
      }
      const owner = actor?.role === 'owner' || rawPayload.impersonator === config.ownerEmail;
      if (!actor || actor.status !== 'active' || !owner || !target || target.status !== 'active' || !active || !supportActive) {
        return reply.status(401).send({ error: 'Support session revoked', code: 'UNAUTHORIZED' });
      }
      effectiveRole = target.role || 'user';
    }
    request.user = {
      email:        rawPayload.email,
      role:         effectiveRole,
      impersonated: true,
      impersonator: rawPayload.impersonator,
      supportSession: true,
    };
    return;
  }

  // jwt.verify above authenticated this email. Check the Redis session and
  // current account concurrently, and require both before attaching either.
  if (typeof rawPayload.email !== 'string' || !rawPayload.email) {
    return reply.status(401).send({ error: 'invalid_token', code: 'UNAUTHORIZED' });
  }
  const profile = path === '/v1/users/me';
  let result, userDoc;
  try {
    [result, userDoc] = await Promise.all([
      validateSession(token),
      profile ? getPublicUser(rawPayload.email) : getUser(rawPayload.email),
    ]);
  } catch (err) {
    request.log?.error?.({ err }, '[auth] session or account lookup failed');
    return reply.status(503).send({ error: 'Authentication service is unavailable', code: 'UNAVAILABLE' });
  }
  if (!result.valid) {
    return reply.status(401).send({ error: result.reason, code: 'UNAUTHORIZED' });
  }
  if (!userDoc) {
    return reply.status(401).send({ error: 'account_unavailable', code: 'UNAUTHORIZED' });
  }
  if (userDoc?.status === 'blocked') {
    return reply.status(403).send({ error: 'Account blocked', code: 'ACCOUNT_BLOCKED' });
  }

  // Role changes apply to the next request, including an older staff JWT.
  let role = result.client === ADMIN_MOBILE_CLIENT
    ? mobileStaffRole(result.email, userDoc, config.ownerEmail)
    : userDoc.role ?? result.role ?? 'user';
  if (!role) {
    return reply.status(401).send({ error: 'Staff access was revoked', code: 'STAFF_ACCESS_REVOKED' });
  }

  // Owner override: always gets 'owner' role regardless of DB or JWT state.
  // Emergency safeguard for an existing, non-blocked owner account. Older
  // user records may predate the explicit `status: active` field.
  if (config.ownerEmail && result.email === config.ownerEmail) {
    role = 'owner';
  }

  if (isAiRoute) {
    // Preserve the stable installation used by legacy web clients.
    const installationId = createHash('sha256').update(`web:${result.email.toLowerCase()}`).digest('hex').slice(0, 36);
    request.user = {
      email: result.email, role, plan: userDoc.plan,
      installationId, product: 'web', sessionVersion: 'v2',
    };
    return;
  }

  // Only the projected account omits reusable OTP fields.
  if (profile) request.publicUser = userDoc;
  request.user = {
    email:     result.email,
    sessionId: result.sessionId,
    sessionClient: result.client ?? null,
    ...(isEnrollment && result.accountId && { bootstrapAccountId: result.accountId }),
    plan: userDoc.plan ?? 'free',
    role,
  };
  request.accountQuota = { plan: userDoc.plan, limits: { max_requests_per_day: userDoc.limits?.max_requests_per_day } };
}
