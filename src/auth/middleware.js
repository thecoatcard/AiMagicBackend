import { ADMIN_MOBILE_CLIENT, validateSession } from './session.js';
import { mobileStaffRole } from './roles.js';
import { getUser } from '../db/users.js';
import { config } from '../config.js';
import jwt from 'jsonwebtoken';
import { isAccountSessionActive, isSupportSessionActive } from './supportImpersonation.js';
import { validateInstallationAccessToken } from './v2Session.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Fastify preHandler hook — validates Bearer JWT on all /v1/* routes.
 * Attaches { email, sessionId, role, impersonated? } to request.user on success.
 * Also checks that the user's account is not blocked.
 *
 * Impersonation: legacy impersonation tokens remain self-contained for
 * compatibility. New support sessions also require the active owner session
 * and Redis support-session marker. Both are read-only.
 */
export async function authenticate(request, reply) {
  const isAiRoute = request.url?.startsWith('/v1/ai/');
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
  if (isAiRoute && rawPayload.client === ADMIN_MOBILE_CLIENT) {
    return reply.status(403).send({ error: 'Staff mobile sessions cannot use the AI gateway', code: 'FORBIDDEN' });
  }

  if (rawPayload.typ === 'gateway_access_v2') {
    const result = await validateInstallationAccessToken(token);
    if (!result.valid) {
      return reply.status(401).send({ error: result.reason, code: 'UNAUTHORIZED' });
    }
    request.user = {
      email: result.email,
      role: result.role,
      plan: result.plan,
      product: result.product,
      installationId: result.installationId,
      sessionVersion: 'v2',
    };
    return;
  }

  if (rawPayload.impersonated) {
    if (rawPayload.supportSession && tokenFromQuery) {
      return reply.status(403).send({ error: 'Support tokens cannot be used in URLs', code: 'FORBIDDEN' });
    }
    // Block mutating actions for impersonated sessions
    if (MUTATING_METHODS.has(request.method)) {
      return reply.status(403).send({ error: 'Impersonated sessions are read-only', code: 'IMPERSONATION_READ_ONLY' });
    }
    let effectiveRole = rawPayload.role ?? 'user';
    if (rawPayload.supportSession) {
      // New support-tab tokens remain bound to the owner's live session and
      // both accounts' current state. Legacy impersonation tokens stay on the
      // compatibility path until the web UI has migrated.
      const [actor, target, active, supportActive] = await Promise.all([
        getUser(rawPayload.impersonator),
        getUser(rawPayload.email),
        isAccountSessionActive(rawPayload.impersonator, rawPayload.impersonatorSessionId),
        isSupportSessionActive(rawPayload.jti),
      ]);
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
    };
    return;
  }

  if (isAiRoute) {
    // Web sessions are valid for AI routes — synthesise a v2-style user with
    // product 'web' and a stable installation id derived from the email so that
    // live sessions, capabilities, and usage reporting all work correctly.
    const result = await validateSession(token);
    if (!result.valid) {
      return reply.status(401).send({ error: result.reason, code: 'UNAUTHORIZED' });
    }
    let userDoc;
    try {
      userDoc = await getUser(result.email);
    } catch (err) {
      request.log?.error?.({ err }, '[auth] account lookup failed');
      return reply.status(503).send({ error: 'Authentication service is unavailable', code: 'UNAVAILABLE' });
    }
    if (!userDoc) {
      return reply.status(401).send({ error: 'account_unavailable', code: 'UNAUTHORIZED' });
    }
    if (userDoc?.status === 'blocked') {
      return reply.status(403).send({ error: 'Account blocked', code: 'ACCOUNT_BLOCKED' });
    }
    let role = result.role ?? userDoc?.role ?? 'user';
    if (config.ownerEmail && result.email === config.ownerEmail) {
      role = 'owner';
    }
    // Derive a stable installation id from email — consistent across sessions.
    const { createHash } = await import('crypto');
    const installationId = createHash('sha256').update(`web:${result.email.toLowerCase()}`).digest('hex').slice(0, 36);
    request.user = {
      email: result.email,
      role,
      plan: userDoc?.plan,
      installationId,
      product: 'web',
      sessionVersion: 'v2',
    };
    return;
  }

  // ── Normal path: full session validation ─────────────────────────────────
  const result = await validateSession(token);

  if (!result.valid) {
    return reply.status(401).send({ error: result.reason, code: 'UNAUTHORIZED' });
  }

  // A Redis session is not sufficient after its account record disappears.
  // Storage failures are service failures, while a confirmed missing account
  // is an authentication failure. Both paths fail closed.
  let userDoc;
  try {
    userDoc = await getUser(result.email);
  } catch (err) {
    request.log?.error?.({ err }, '[auth] account lookup failed');
    return reply.status(503).send({ error: 'Authentication service is unavailable', code: 'UNAVAILABLE' });
  }
  if (!userDoc) {
    return reply.status(401).send({ error: 'account_unavailable', code: 'UNAUTHORIZED' });
  }
  if (userDoc?.status === 'blocked') {
    return reply.status(403).send({ error: 'Account blocked', code: 'ACCOUNT_BLOCKED' });
  }

  // Determine role: JWT → DB fallback → default 'user'
  let role = result.client === ADMIN_MOBILE_CLIENT
    ? mobileStaffRole(result.email, userDoc, config.ownerEmail)
    : result.role ?? userDoc?.role ?? 'user';
  if (!role) {
    return reply.status(401).send({ error: 'Staff access was revoked', code: 'STAFF_ACCESS_REVOKED' });
  }

  // Owner override: always gets 'owner' role regardless of DB or JWT state.
  // Emergency safeguard for an existing, non-blocked owner account. Older
  // user records may predate the explicit `status: active` field.
  if (config.ownerEmail && result.email === config.ownerEmail) {
    role = 'owner';
  }

  request.user = {
    email:     result.email,
    sessionId: result.sessionId,
    sessionClient: result.client ?? null,
    role,
  };
}
