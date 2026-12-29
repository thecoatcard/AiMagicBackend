import { randomUUID } from 'crypto';
import { getDb } from './client.js';

const COLLECTION = 'installations';
const PRODUCTS = new Set(['web', 'flow', 'dictation', 'interview', 'coatcard', 'flow_android']);
const PLATFORMS = new Set(['web', 'windows', 'macos', 'linux', 'android']);

function requireValue(value, name, maxLength = 200) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new TypeError(`${name} is required`);
  }
  return value;
}

function validateProductAndPlatform(product, platform) {
  if (!PRODUCTS.has(product)) throw new TypeError('Unsupported product');
  if (product === 'flow_android' && platform !== 'android') throw new TypeError('Android product requires Android platform');
  if (!PLATFORMS.has(platform)) throw new TypeError('Unsupported platform');
  if (product === 'web' && platform !== 'web') throw new TypeError('Web sessions require web platform');
  if (product !== 'web' && platform === 'web') throw new TypeError('Native products cannot use web platform');
}

export async function createInstallation({ accountEmail, accountId, product, platform, version, publicKey = null }) {
  const email = requireValue(accountEmail, 'accountEmail', 320).toLowerCase();
  validateProductAndPlatform(product, platform);
  requireValue(version, 'version', 100);
  if (publicKey !== null) requireValue(publicKey, 'publicKey', 4096);

  const installation = {
    installation_id: randomUUID(),
    account_email: email,
    ...(accountId && { account_id: accountId }),
    product,
    platform,
    version,
    public_key: publicKey,
    state: 'active',
    created_at: new Date(),
    updated_at: new Date(),
    revoked_at: null,
  };
  await (await getDb()).collection(COLLECTION).insertOne(installation);
  return installation;
}

export async function getActiveInstallation(installationId, { authoritative = false } = {}) {
  const id = requireValue(installationId, 'installationId', 100);
  return (await getDb()).collection(COLLECTION).findOne({
    installation_id: id,
    state: 'active',
    revoked_at: null,
  }, authoritative ? { readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 3000 } : undefined);
}

/** Support authorization never uses the ordinary installation cache. */
export async function isActiveWebSupportInstallation({ accountEmail, installationId }) {
  const id = requireValue(installationId, 'installationId', 100);
  const email = requireValue(accountEmail, 'accountEmail', 320).toLowerCase();
  const active = await (await getDb()).collection(COLLECTION).findOne({
    installation_id: id, account_email: email, product: 'web', platform: 'web', state: 'active', revoked_at: null,
  }, { projection: { _id: 1 }, readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 2000 });
  return Boolean(active);
}

export async function revokeInstallation(installationId, reason = 'operator') {
  const id = requireValue(installationId, 'installationId', 100);
  const result = await (await getDb()).collection(COLLECTION).updateOne(
    { installation_id: id, state: 'active', revoked_at: null },
    { $set: { state: 'revoked', revoked_at: new Date(), updated_at: new Date(), revocation_reason: reason } },
  );
  return result.modifiedCount === 1;
}

export async function hasRevokedInstallation({ installationId, accountEmail, product }) {
  const row = await (await getDb()).collection(COLLECTION).findOne({
    installation_id: installationId, account_email: accountEmail, product, state: 'revoked',
  }, { projection: { revoked_at: 1 } });
  return row?.revoked_at instanceof Date && Number.isFinite(row.revoked_at.getTime());
}

/**
 * Active installations of one product for an account, newest first.
 * The session limit is applied per product (web, flow, dictation, interview).
 */
export async function listActiveInstallations(accountEmail, product, { accountId, includeLegacy = true } = {}) {
  const email = requireValue(accountEmail, 'accountEmail', 320).toLowerCase();
  return (await getDb()).collection(COLLECTION)
    .find({ account_email: email, product, state: 'active', revoked_at: null,
      ...(accountId && (includeLegacy ? { $or: [{ account_id: accountId }, { account_id: null }] } : { account_id: accountId })) })
    .sort({ created_at: -1, _id: -1 })
    .toArray();
}

export async function ensureInstallationIndexes() {
  const collection = (await getDb()).collection(COLLECTION);
  await Promise.all([
    collection.createIndex({ installation_id: 1 }, { unique: true }),
    collection.createIndex({ account_email: 1, state: 1 }),
    collection.createIndex({ account_email: 1, product: 1, state: 1, created_at: -1 }),
    collection.createIndex({ revoked_at: 1 }, { sparse: true }),
  ]);
}
