import { createHash, randomBytes, randomUUID } from 'crypto';
import { getDb } from './client.js';

const COLLECTION = 'refresh_tokens';
const DEFAULT_TTL_SECONDS = 30 * 24 * 60 * 60;
const REPLAY_GRACE_MS = 30_000;

export function hashRefreshToken(token) {
  if (typeof token !== 'string' || token.length < 32) throw new TypeError('Invalid refresh token');
  return createHash('sha256').update(token).digest('hex');
}

function newRefreshToken() {
  return randomBytes(48).toString('base64url');
}

function expiresAt(ttlSeconds) {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > DEFAULT_TTL_SECONDS) {
    throw new TypeError('Invalid refresh token TTL');
  }
  return new Date(Date.now() + ttlSeconds * 1000);
}

export async function issueRefreshToken({ accountEmail, accountId, installationId, familyId = randomUUID(), ttlSeconds = DEFAULT_TTL_SECONDS, parentTokenId = null }) {
  if (typeof accountEmail !== 'string' || !accountEmail || typeof installationId !== 'string' || !installationId) {
    throw new TypeError('accountEmail and installationId are required');
  }
  const token = newRefreshToken();
  const record = {
    token_id: randomUUID(),
    token_hash: hashRefreshToken(token),
    family_id: familyId,
    parent_token_id: parentTokenId,
    account_email: accountEmail.toLowerCase(),
    ...(accountId && { account_id: accountId }),
    installation_id: installationId,
    created_at: new Date(),
    expires_at: expiresAt(ttlSeconds),
    used_at: null,
    revoked_at: null,
    replaced_by: null,
  };
  await (await getDb()).collection(COLLECTION).insertOne(record);
  return { token, record };
}

/**
 * Consumes a refresh token exactly once. Reuse of a known token revokes its
 * complete family, including a concurrent successor, before reporting replay.
 */
export async function rotateRefreshToken(token, { ttlSeconds = DEFAULT_TTL_SECONDS } = {}) {
  const tokenHash = hashRefreshToken(token);
  const db = await getDb();
  const collection = db.collection(COLLECTION);
  const now = new Date();
  const consumed = await collection.findOneAndUpdate(
    { token_hash: tokenHash, used_at: null, revoked_at: null, expires_at: { $gt: now } },
    { $set: { used_at: now } },
    { returnDocument: 'before' },
  );
  const current = consumed?.value ?? consumed;

  if (!current || !current.token_id) {
    const existing = await collection.findOne({ token_hash: tokenHash });
    // A client can lose the response of a successful rotation (dropped connection, app killed before
    // saving). Retrying the same token right after is not theft: hand out a fresh sibling and keep the
    // session, instead of revoking the whole family and logging the device out.
    if (
      existing?.family_id && !existing.revoked_at && existing.used_at
      && existing.expires_at > now && now - existing.used_at <= REPLAY_GRACE_MS
    ) {
      const issued = await issueRefreshToken({
        accountEmail: existing.account_email,
        accountId: existing.account_id,
        installationId: existing.installation_id,
        familyId: existing.family_id,
        parentTokenId: existing.token_id,
        ttlSeconds,
      });
      return { status: 'rotated', previous: existing, ...issued };
    }
    if (existing?.family_id) {
      await collection.updateMany(
        { family_id: existing.family_id, revoked_at: null },
        { $set: { revoked_at: now, revocation_reason: 'refresh_replay' } },
      );
      return { status: 'replay' };
    }
    return { status: 'invalid' };
  }

  const issued = await issueRefreshToken({
    accountEmail: current.account_email,
    accountId: current.account_id,
    installationId: current.installation_id,
    familyId: current.family_id,
    parentTokenId: current.token_id,
    ttlSeconds,
  });
  await collection.updateOne(
    { token_id: current.token_id, replaced_by: null },
    { $set: { replaced_by: issued.record.token_id } },
  );
  return { status: 'rotated', previous: current, ...issued };
}

export async function revokeRefreshFamily(familyId, reason = 'logout') {
  if (typeof familyId !== 'string' || !familyId) throw new TypeError('familyId is required');
  const result = await (await getDb()).collection(COLLECTION).updateMany(
    { family_id: familyId, revoked_at: null },
    { $set: { revoked_at: new Date(), revocation_reason: reason } },
  );
  return result.modifiedCount;
}

export async function revokeRefreshTokensForInstallation(installationId, reason = 'superseded') {
  if (typeof installationId !== 'string' || !installationId) throw new TypeError('installationId is required');
  const result = await (await getDb()).collection(COLLECTION).updateMany(
    { installation_id: installationId, revoked_at: null },
    { $set: { revoked_at: new Date(), revocation_reason: reason } },
  );
  return result.modifiedCount;
}

export async function findActiveRefreshToken(token) {
  return (await getDb()).collection(COLLECTION).findOne({
    token_hash: hashRefreshToken(token), revoked_at: null, expires_at: { $gt: new Date() },
  });
}

// Advisory lookup only: never use this result to authorize a refresh.
export async function findRevokedRefreshBinding(token, installationId) {
  const row = await (await getDb()).collection(COLLECTION).findOne({
    token_hash: hashRefreshToken(token), installation_id: installationId, used_at: null,
    expires_at: { $gt: new Date() },
  }, { projection: { account_email: 1, revoked_at: 1 } });
  return row?.revoked_at instanceof Date && Number.isFinite(row.revoked_at.getTime())
    ? row.account_email : null;
}

export async function revokeRefreshToken(token, reason = 'logout') {
  const tokenHash = hashRefreshToken(token);
  const record = await (await getDb()).collection(COLLECTION).findOne({ token_hash: tokenHash });
  if (!record?.family_id) return 0;
  return revokeRefreshFamily(record.family_id, reason);
}

export async function ensureRefreshTokenIndexes() {
  const collection = (await getDb()).collection(COLLECTION);
  await Promise.all([
    collection.createIndex({ token_hash: 1 }, { unique: true }),
    collection.createIndex({ family_id: 1, revoked_at: 1 }),
    collection.createIndex({ installation_id: 1, revoked_at: 1 }),
    collection.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }),
  ]);
}
