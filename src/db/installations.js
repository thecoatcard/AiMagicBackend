import { randomUUID } from 'crypto';
import { getDb } from './client.js';

const COLLECTION = 'installations';
const PRODUCTS = new Set(['web', 'flow', 'dictation', 'interview']);
const PLATFORMS = new Set(['web', 'windows', 'macos', 'linux', 'android']);

function requireValue(value, name, maxLength = 200) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new TypeError(`${name} is required`);
  }
  return value;
}

function validateProductAndPlatform(product, platform) {
  if (!PRODUCTS.has(product)) throw new TypeError('Unsupported product');
  if (!PLATFORMS.has(platform)) throw new TypeError('Unsupported platform');
  if (product === 'web' && platform !== 'web') throw new TypeError('Web sessions require web platform');
  if (product !== 'web' && platform === 'web') throw new TypeError('Native products cannot use web platform');
}

export async function createInstallation({ accountEmail, product, platform, version, publicKey = null }) {
  const email = requireValue(accountEmail, 'accountEmail', 320).toLowerCase();
  validateProductAndPlatform(product, platform);
  requireValue(version, 'version', 100);
  if (publicKey !== null) requireValue(publicKey, 'publicKey', 4096);

  const installation = {
    installation_id: randomUUID(),
    account_email: email,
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

export async function getActiveInstallation(installationId) {
  const id = requireValue(installationId, 'installationId', 100);
  return (await getDb()).collection(COLLECTION).findOne({
    installation_id: id,
    state: 'active',
    revoked_at: null,
  });
}

export async function revokeInstallation(installationId, reason = 'operator') {
  const id = requireValue(installationId, 'installationId', 100);
  const result = await (await getDb()).collection(COLLECTION).updateOne(
    { installation_id: id, state: 'active', revoked_at: null },
    { $set: { state: 'revoked', revoked_at: new Date(), updated_at: new Date(), revocation_reason: reason } },
  );
  return result.modifiedCount === 1;
}

export async function ensureInstallationIndexes() {
  const collection = (await getDb()).collection(COLLECTION);
  await Promise.all([
    collection.createIndex({ installation_id: 1 }, { unique: true }),
    collection.createIndex({ account_email: 1, state: 1 }),
    collection.createIndex({ revoked_at: 1 }, { sparse: true }),
  ]);
}
