import jwt from 'jsonwebtoken';
import { createInstallationVerdictCache } from './installationVerdictCache.js';
import { credentialAccountId, credentialMatchesAccount } from './credentialIdentity.js';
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
    ...(installation.account_id && { account_id: installation.account_id }),
  }, config.jwtSecret, { expiresIn: ACCESS_TTL_SECONDS, audience: 'gateway' });
}

// These caches accelerate installation binding only. Account authorization is
// always reconstructed from a fresh primary read.
const authCacheTtlMs = () => Number(process.env.AUTH_CACHE_TTL_MS ?? 15_000);
const AUTH_CACHE_MAX = 5_000;
// Shared installation-binding receipt for fast-path clients.
const SHARED_AUTH_TTL_SECONDS = 120;
const validAuthCache = createInstallationVerdictCache({ maxEntries: AUTH_CACHE_MAX, ttlMs: authCacheTtlMs });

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
  if (!installation || installation.account_email !== record.account_email ||
      (installation.account_id ?? null) !== (record.account_id ?? null)) return { status: 'invalid' };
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
async function enforceInstallationLimit({ accountEmail, accountId, includeLegacy, role, product, keep }) {
  const limit = Math.max(1, (role === 'admin' || role === 'owner') ? await getMaxSessionsAdmin() : await getMaxSessionsUser());
  const active = await listActiveInstallations(accountEmail, product, { accountId, includeLegacy });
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
  const user = await getUser(accountEmail, { authOnly: true });
  if (!isActiveUser(user)) throw new Error('ACCOUNT_UNAVAILABLE');
  const accountId = credentialAccountId(user);
  const installation = await createInstallation({ accountEmail: user.email, accountId, product, platform, version, publicKey });
  try {
    const refresh = await issueRefreshToken({
      accountEmail: user.email,
      accountId,
      installationId: installation.installation_id,
      ttlSeconds: REFRESH_TTL_SECONDS,
    });
    const superseded = await enforceInstallationLimit({ accountEmail: user.email, accountId,
      includeLegacy: user.has_retirement !== true, role: role ?? user.role ?? 'user', product, keep: installation });
    if (accountId && !credentialMatchesAccount(accountId, await getUser(user.email, { authOnly: true }))) {
      throw new Error('ACCOUNT_UNAVAILABLE');
    }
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
      await revokeRefreshTokensForInstallation(installation.installation_id, 'refresh_token_issue_failed');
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
    getUser(rotated.previous.account_email, { authOnly: true }),
  ]);
  if (!installation || !isActiveUser(user) || installation.account_email !== user.email.toLowerCase() ||
      (installation.account_id ?? null) !== (rotated.previous.account_id ?? null) ||
      !credentialMatchesAccount(installation.account_id, user)) {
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
  const accountEmail = payload.email.toLowerCase();
  const cacheKey = authKey(payload.installation_id, accountEmail, payload.product);
  const sharedKey = `gateway:auth:v1:${cacheKey}`;
  const shared = config.fastPathFor?.(accountEmail);
  const bound = value => value?.valid === true && value.installationId === payload.installation_id &&
    value.product === payload.product && typeof value.email === 'string' && value.email.toLowerCase() === accountEmail &&
    (value.accountId ?? null) === (payload.account_id ?? null);

  async function installationBinding() {
    const cached = validAuthCache.get(cacheKey);
    if (bound(cached)) return { receipt: cached, origin: 'local' };
    if (shared) {
      try {
        const raw = await getRedis().get(sharedKey);
        const receipt = raw ? JSON.parse(raw) : null;
        if (bound(receipt)) return { receipt, origin: 'redis' };
      } catch { /* Unavailable or unreadable shared entries do not establish a binding. */ }
    }
    const installation = await getActiveInstallation(payload.installation_id);
    if (!installation || installation.account_email !== accountEmail || installation.product !== payload.product ||
        (payload.account_id != null && payload.account_id !== installation.account_id)) {
      return { receipt: null, missing: !installation };
    }
    return { origin: 'db', receipt: {
      valid: true, email: accountEmail, product: installation.product, installationId: installation.installation_id,
      ...(installation.account_id && { accountId: installation.account_id }),
    } };
  }

  try {
    const [{ receipt, origin, missing }, user] = await Promise.all([
      installationBinding(),
      getUser(payload.email, { authOnly: true }),
    ]);
    if (!receipt) {
      const revoked = missing && isActiveUser(user) && await hasRevokedInstallation({
        installationId: payload.installation_id, accountEmail, product: payload.product,
      });
      return { valid: false, reason: revoked ? 'installation_revoked' : 'invalid_token' };
    }
    // A cached installation receipt must never restore stale role, plan, or
    // account status after a legacy administrator mutates the account.
    if (!isActiveUser(user) || !credentialMatchesAccount(receipt.accountId, user)) {
      return { valid: false, reason: 'account_unavailable' };
    }
    const resolvedAccountId = credentialAccountId(user);
    const result = {
      valid: true, email: user.email, role: user.role ?? 'user', plan: user.plan ?? 'free',
      product: receipt.product, installationId: receipt.installationId,
      ...(resolvedAccountId && { accountId: resolvedAccountId }),
    };
    if (shared && origin === 'db') {
      void Promise.resolve().then(() => getRedis().set(sharedKey, JSON.stringify(receipt), 'EX', SHARED_AUTH_TTL_SECONDS)).catch(() => {});
    }
    if (origin !== 'local') validAuthCache.set(cacheKey, receipt);
    return result;
  } catch {
    return { valid: false, reason: 'auth_store_unavailable' };
  }
}
