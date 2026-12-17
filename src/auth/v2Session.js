import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { getUser, getUserForLogin } from '../db/users.js';
import { getRedis } from '../redis/client.js';
import { createInstallation, getActiveInstallation, hasRevokedInstallation, listActiveInstallations, revokeInstallation } from '../db/installations.js';
import { getMaxSessionsAdmin, getMaxSessionsUser } from '../redis/systemConfig.js';
import { findActiveRefreshToken, findRevokedRefreshBinding, issueRefreshToken, rotateRefreshToken, revokeRefreshFamily, revokeRefreshTokensForInstallation } from '../db/refreshTokens.js';

export const ACCESS_TTL_SECONDS = 15 * 60;
export const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

function signAccessToken({ accountEmail, role, plan, installation }) {
  return jwt.sign({
    typ: 'gateway_access_v2',
    email: accountEmail,
    role,
    plan,
    product: installation.product,
    installation_id: installation.installation_id,
  }, config.jwtSecret, { expiresIn: ACCESS_TTL_SECONDS, audience: 'gateway' });
}

// Only successful checks are kept, so a block or revoke takes effect within this window.
// Two database reads per request become one per installation every few seconds.
const authCacheTtlMs = () => Number(process.env.AUTH_CACHE_TTL_MS ?? 15_000);
const AUTH_CACHE_MAX = 5_000;
// Redis copy for fast path accounts. A block or revoke is seen after this many seconds at most.
const SHARED_AUTH_TTL_SECONDS = 120;
const validAuthCache = new Map();

export function clearInstallationAuthCache() {
  validAuthCache.clear();
}

function authKey(id, email, product) {
  return `${id}|${email.toLowerCase()}|${product}`;
}

async function endInstallation(installation, reason) {
  const { installation_id: id, account_email: email, product } = installation;
  await revokeInstallation(id, reason);
  const key = authKey(id, email, product);
  validAuthCache.delete(key);
  await Promise.all([
    revokeRefreshTokensForInstallation(id, reason),
    getRedis().del('gateway:auth:v1:' + key),
  ]);
}

// A client-supplied ID is only a consistency check. Resolve the target
// through the refresh token, including for clients that omit the ID.
async function boundInstallation(token, { web, installationId }) {
  const record = await findActiveRefreshToken(token);
  if (!record) return { status: 'invalid' };
  if (installationId && installationId !== record.installation_id) return { status: 'mismatch' };
  const installation = await getActiveInstallation(record.installation_id);
  if (!installation || installation.account_email !== record.account_email) return { status: 'invalid' };
  if ((installation.product === 'web') !== web) return { status: 'mismatch' };
  return { status: 'bound', installation };
}

export async function logoutInstallationSession(token, binding) {
  const { installation } = await boundInstallation(token, binding);
  if (installation) await endInstallation(installation, 'logout');
}

export async function logoutAccessSession(user) {
  const installation = await getActiveInstallation(user.installationId);
  if (installation?.account_email === user.email.toLowerCase() && installation.product === user.product) {
    await endInstallation(installation, 'logout');
  }
}

function isActiveUser(user) {
  return Boolean(user && user.status === 'active');
}

/**
 * Keeps at most the role's session limit (1 user, 3 admin or owner) of active installations for
 * this account and product. Older ones are revoked and their refresh tokens die with them, so the
 * previous device is signed out. Other products are never touched: web, flow, dictation and
 * interview each have their own slot.
 */
async function enforceInstallationLimit({ accountEmail, role, product, keep }) {
  const limit = Math.max(1, (role === 'admin' || role === 'owner') ? await getMaxSessionsAdmin() : await getMaxSessionsUser());
  const active = await listActiveInstallations(accountEmail, product);
  // Concurrent sign-ins must agree on the winners (newest, then Mongo _id).
  // Keeping each caller's own installation can revoke both of them.
  const stale = active.slice(limit);
  for (const old of stale) await endInstallation(old, 'superseded');
  if (!active.slice(0, limit).some(row => row.installation_id === keep.installation_id)) {
    throw new Error('SESSION_SUPERSEDED');
  }
  return stale.length;
}

export async function createInstallationSession({ accountEmail, role, plan = 'free', product, platform, version, publicKey = null }) {
  const user = await getUser(accountEmail);
  if (!isActiveUser(user)) throw new Error('ACCOUNT_UNAVAILABLE');
  const installation = await createInstallation({ accountEmail, product, platform, version, publicKey });
  try {
    const refresh = await issueRefreshToken({
      accountEmail,
      installationId: installation.installation_id,
      ttlSeconds: REFRESH_TTL_SECONDS,
    });
    const superseded = await enforceInstallationLimit({ accountEmail, role: role ?? user.role ?? 'user', product, keep: installation });
    return {
      superseded,
      accessToken: signAccessToken({ accountEmail, role: role ?? user.role ?? 'user', plan, installation }),
      accessExpiresIn: ACCESS_TTL_SECONDS,
      refreshToken: refresh.token,
      refreshExpiresAt: refresh.record.expires_at,
      installation,
    };
  } catch (error) {
    // Do not leave an apparently active installation behind when the session
    // cannot acquire its refresh-token family. If Mongo remains available this
    // is revoked immediately; the original persistence failure is preserved.
    try {
      await revokeInstallation(installation.installation_id, 'refresh_token_issue_failed');
    } catch {
      // Preserve the primary failure. Validation still fails closed whenever
      // the backing store is unavailable.
    }
    throw error;
  }
}

export async function rotateInstallationSession(refreshToken, binding) {
  // Reject a mismatched device or product before consuming the refresh token.
  if (binding) {
    const result = await boundInstallation(refreshToken, binding);
    if (result.status !== 'bound') {
      // Preserve generic denial unless we can positively confirm a revoked Coatcard
      // installation for this exact unexpired refresh credential and active account.
      if (result.status === 'invalid' && !binding.web && binding.installationId) {
        const installationId = binding.installationId;
        const accountEmail = await findRevokedRefreshBinding(refreshToken, installationId);
        if (accountEmail && await hasRevokedInstallation({ installationId, accountEmail, product: 'coatcard' }) &&
            isActiveUser(await getUserForLogin(accountEmail))) return { status: 'installation_revoked' };
      }
      return result;
    }
  }
  const rotated = await rotateRefreshToken(refreshToken, { ttlSeconds: REFRESH_TTL_SECONDS });
  if (rotated.status !== 'rotated') return rotated;

  const [installation, user] = await Promise.all([
    getActiveInstallation(rotated.previous.installation_id),
    getUserForLogin(rotated.previous.account_email),
  ]);
  if (!installation || !isActiveUser(user) || installation.account_email !== user.email.toLowerCase()) {
    await revokeRefreshFamily(rotated.previous.family_id, 'installation_or_account_inactive');
    return { status: 'revoked' };
  }
  return {
    status: 'rotated',
    accessToken: signAccessToken({
      accountEmail: user.email,
      role: user.role ?? 'user',
      plan: user.plan ?? 'free',
      installation,
    }),
    accessExpiresIn: ACCESS_TTL_SECONDS,
    refreshToken: rotated.token,
    refreshExpiresAt: rotated.record.expires_at,
    installation,
    user: { email: user.email, role: user.role ?? 'user', plan: user.plan ?? 'free' },
  };
}

export async function validateInstallationAccessToken(token) {
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret, { audience: 'gateway' });
  } catch (error) {
    return { valid: false, reason: error.name === 'TokenExpiredError' ? 'token_expired' : 'invalid_token' };
  }
  if (payload.typ !== 'gateway_access_v2' || !payload.installation_id ||
      typeof payload.email !== 'string' || !payload.email || !payload.product) {
    return { valid: false, reason: 'invalid_token' };
  }
  const cacheKey = authKey(payload.installation_id, payload.email, payload.product);
  const cached = validAuthCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.result;
  validAuthCache.delete(cacheKey);
  // Fast path accounts also keep the verified user in Redis, so a cold process or a second instance
  // does not read MongoDB on the request path.
  const sharedKey = `gateway:auth:v1:${cacheKey}`;
  const shared = config.fastPathFor?.(payload.email);
  if (shared) {
    const raw = await getRedis().get(sharedKey).catch(() => null);
    if (raw) {
      try {
        const result = JSON.parse(raw);
        validAuthCache.set(cacheKey, { result, expires: Date.now() + authCacheTtlMs() });
        return result;
      } catch { /* fall through to the database */ }
    }
  }
  try {
    const [installation, user] = await Promise.all([
      getActiveInstallation(payload.installation_id),
      getUser(payload.email),
    ]);
    const accountEmail = payload.email.toLowerCase();
    if (!installation || installation.account_email !== accountEmail || installation.product !== payload.product) {
      const revoked = !installation && isActiveUser(user) && await hasRevokedInstallation({
        installationId: payload.installation_id, accountEmail, product: payload.product,
      });
      return { valid: false, reason: revoked ? 'installation_revoked' : 'invalid_token' };
    }
    if (!isActiveUser(user)) return { valid: false, reason: 'account_unavailable' };
    const result = {
      valid: true,
      email: user.email,
      role: user.role ?? 'user',
      plan: user.plan ?? 'free',
      product: installation.product,
      installationId: installation.installation_id,
    };
    if (shared) getRedis().set(sharedKey, JSON.stringify(result), 'EX', SHARED_AUTH_TTL_SECONDS).catch(() => {});
    if (authCacheTtlMs() > 0) {
      validAuthCache.set(cacheKey, { result, expires: Date.now() + authCacheTtlMs() });
      // Maps keep insertion order, so the first key is the oldest entry.
      while (validAuthCache.size > AUTH_CACHE_MAX) validAuthCache.delete(validAuthCache.keys().next().value);
    }
    return result;
  } catch {
    return { valid: false, reason: 'auth_store_unavailable' };
  }
}
