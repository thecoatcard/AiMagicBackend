import { ObjectId } from 'mongodb';
import { getDb } from '../db/client.js';
import { hashRefreshToken, revokeRefreshTokensForInstallation } from '../db/refreshTokens.js';
import { revokeInstallation } from '../db/installations.js';
import {
  createInstallationSession, rotateInstallationSession, validateInstallationAccessToken,
} from './v2Session.js';
import { resolveBoundPrivateProjectAccount } from '../routes/privateProjectWorkspaces.js';

const FRESH_PROOF_MS = 60_000;
const plainEmail = value => typeof value === 'string' && value.length <= 320 &&
  /^[^\s@]+@[^\s@]+$/.test(value) && value === value.toLowerCase();
const validCredential = value => typeof value === 'string' && value.length >= 32 && value.length <= 4096;
const sessionIdentity = (installationId, email) => ({ sessionVersion: 'v2', product: 'web', installationId, email });
const denied = () => Object.freeze({ valid: false });
const sameId = (first, second) => first instanceof ObjectId && second instanceof ObjectId && first.equals(second);

async function exactActiveAccount(db, id, email) {
  if (!(id instanceof ObjectId) || !plainEmail(email)) return null;
  const account = await db.collection('users').findOne({ _id: id, email, status: 'active' }, {
    projection: { _id: 1, email: 1, status: 1, role: 1, plan: 1 },
  });
  return sameId(account?._id, id) && account.email === email && account.status === 'active' ? account : null;
}

/**
 * Unmounted experiment; no production auth path calls this. Never expose
 * captureFreshSignIn to request data. Only the trusted, fresh sign-in callback
 * with the canonical account selected as part of OTP verification may call it.
 */
export function createPrivateWebBindingExperiment({ enabled, database = getDb, clock = Date.now } = {}) {
  if (enabled !== true) return null;
  const permits = new WeakMap();
  function expired(proof) {
    const now = clock();
    return !Number.isFinite(now) || now < proof.issuedAt || now >= proof.issuedAt + FRESH_PROOF_MS;
  }
  async function cleanup(installationId) {
    // Only a newly minted experimental installation is cleaned up. No
    // existing sessions are rebound or backfilled.
    await Promise.allSettled([
      revokeInstallation(installationId, 'private_binding_not_established'),
      revokeRefreshTokensForInstallation(installationId, 'private_binding_not_established'),
    ]);
  }

  return Object.freeze({
    async captureFreshSignIn({ accountId, email, method } = {}) {
      if (method !== 'fresh-otp' || !plainEmail(email) || !(accountId instanceof ObjectId)) return null;
      const issuedAt = clock();
      if (!Number.isFinite(issuedAt)) return null;
      const canonicalId = new ObjectId(accountId.toHexString());
      if (!await exactActiveAccount(await database(), canonicalId, email)) return null;
      const proof = Object.freeze({});
      permits.set(proof, { accountId: canonicalId, email, issuedAt });
      return proof;
    },

    async mint(proof) {
      const bound = permits.get(proof);
      if (!bound) return denied();
      permits.delete(proof); // Consumed before awaits; concurrent use cannot replay.
      if (expired(bound)) return denied();
      const db = await database();
      const account = await exactActiveAccount(db, bound.accountId, bound.email);
      if (!account || expired(bound)) return denied();

      const issued = await createInstallationSession({
        accountEmail: bound.email, role: account.role ?? 'user', plan: account.plan ?? 'free',
        product: 'web', platform: 'web', version: 'private-web-binding-experiment',
      });
      const installationId = issued.installation.installation_id;
      let keep = false;
      try {
        if (expired(bound) || !await exactActiveAccount(db, bound.accountId, bound.email)) return denied();
        const write = await db.collection('installations').updateOne({
          installation_id: installationId, account_email: bound.email, product: 'web', platform: 'web',
          state: 'active', revoked_at: null, project_account_id: { $exists: false },
        }, { $set: { project_account_id: bound.accountId } });
        if (write.modifiedCount !== 1) return denied();
        const confirmed = await resolveBoundPrivateProjectAccount(db, sessionIdentity(installationId, bound.email));
        if (!sameId(confirmed, bound.accountId)) return denied();
        keep = true;
        return { valid: true, accountId: confirmed, ...issued };
      } finally {
        if (!keep) await cleanup(installationId);
      }
    },

    async verify(accessToken) {
      if (!validCredential(accessToken)) return denied();
      const result = await validateInstallationAccessToken(accessToken);
      if (!result.valid || result.product !== 'web') return denied();
      const owner = await resolveBoundPrivateProjectAccount(await database(), sessionIdentity(result.installationId, result.email));
      return owner ? { valid: true, accountId: owner, installationId: result.installationId } : denied();
    },

    async refresh(refreshToken) {
      if (!validCredential(refreshToken)) return denied();
      const db = await database();
      // A refresh credential identifies its persisted installation, never a
      // caller-provided address, product, owner ID, or installation ID.
      const row = await db.collection('refresh_tokens').findOne({ token_hash: hashRefreshToken(refreshToken) }, {
        projection: { _id: 0, account_email: 1, installation_id: 1 },
      });
      if (!row || !plainEmail(row.account_email)) return denied();
      const identity = sessionIdentity(row.installation_id, row.account_email);
      const owner = await resolveBoundPrivateProjectAccount(db, identity);
      if (!owner) return denied();

      const rotated = await rotateInstallationSession(refreshToken);
      if (rotated.status !== 'rotated' || rotated.installation?.installation_id !== row.installation_id ||
          rotated.installation.account_email !== row.account_email || rotated.installation.product !== 'web') return denied();
      const confirmed = await resolveBoundPrivateProjectAccount(db, identity);
      if (!sameId(confirmed, owner)) {
        // A generation change during rotation cannot pass the private grant.
        // Do not return credentials; leave broader auth behavior untouched.
        return denied();
      }
      return { valid: true, accountId: confirmed, ...rotated };
    },
  });
}
