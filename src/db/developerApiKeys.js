import { randomUUID } from 'node:crypto';
import { generateApiKey, hashApiKey } from '../developer/apiKeys.js';
import { MAX_ACTIVE_KEYS } from '../developer/limits.js';
import { getDb } from './client.js';

const COLLECTION = 'developer_api_keys';
const ACTIVE_SLOTS = Array.from({ length: MAX_ACTIVE_KEYS }, (_, slot) => slot);
const RECORD_PROJECTION = {
  _id: 0,
  key_id: 1,
  account_email: 1,
  name: 1,
  prefix: 1,
  hash: 1,
  scopes: 1,
  created_at: 1,
  last_used_at: 1,
  revoked_at: 1,
};

function normalizeEmail(accountEmail) {
  if (typeof accountEmail !== 'string' || !accountEmail) throw new TypeError('accountEmail is required');
  return accountEmail.toLowerCase();
}

function activeKeyFilter(keyId) {
  if (typeof keyId !== 'string' || !keyId) throw new TypeError('keyId is required');
  return { key_id: keyId, revoked_at: null };
}

function keyMaterial(key) {
  return {
    key_id: randomUUID(),
    prefix: key.slice(0, 12),
    hash: hashApiKey(key),
    created_at: new Date(),
    last_used_at: null,
  };
}

export async function createDeveloperKey({ accountEmail, name, scopes = ['chat', 'embeddings'] }) {
  const email = normalizeEmail(accountEmail);
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (!trimmedName || trimmedName.length > 64) throw new TypeError('name must be 1 to 64 characters');
  const key = generateApiKey();
  const record = {
    ...keyMaterial(key),
    account_email: email,
    name: trimmedName,
    scopes,
    revoked_at: null,
  };
  const collection = (await getDb()).collection(COLLECTION);
  while (true) {
    const occupied = new Set(await collection.distinct('active_slot', {
      account_email: email,
      active_slot: { $exists: true },
    }));
    const slot = ACTIVE_SLOTS.find(candidate => !occupied.has(candidate));
    if (slot === undefined) {
      throw Object.assign(new Error('Account has reached its active developer API key limit'), { code: 'KEY_LIMIT' });
    }

    try {
      await collection.insertOne({ ...record, active_slot: slot });
      return { key, record };
    } catch (error) {
      // The index arbitrates concurrent claims across app instances.
      if (error?.code !== 11000 || error.keyPattern?.active_slot !== 1) throw error;
    }
  }
}

export async function listDeveloperKeys(accountEmail) {
  const email = normalizeEmail(accountEmail);
  const collection = (await getDb()).collection(COLLECTION);
  const documents = await collection.find(
    { account_email: email },
    { projection: { _id: 0, active_slot: 0, hash: 0, 'history.hash': 0 } },
  ).toArray();
  const records = documents.flatMap(({ history = [], ...current }) => [
    current,
    ...history.map(previous => ({ ...current, ...previous })),
  ]);
  return records.sort((first, second) => second.created_at - first.created_at);
}

export async function listAdminDeveloperKeys({ email, limit, skip }) {
  const filter = email === undefined ? {} : { account_email: normalizeEmail(email) };
  const collection = (await getDb()).collection(COLLECTION);
  // Expand rotated history before paging and join account metadata for the resulting page.
  return collection.aggregate([
    { $match: filter },
    {
      $project: {
        account_email: 1,
        name: 1,
        scopes: 1,
        keys: {
          $concatArrays: [
            [{
              key_id: '$key_id',
              prefix: '$prefix',
              created_at: '$created_at',
              last_used_at: '$last_used_at',
              revoked_at: '$revoked_at',
            }],
            { $ifNull: ['$history', []] },
          ],
        },
      },
    },
    { $unwind: '$keys' },
    {
      $project: {
        _id: 0,
        account_email: 1,
        name: 1,
        scopes: 1,
        key_id: '$keys.key_id',
        prefix: '$keys.prefix',
        created_at: '$keys.created_at',
        last_used_at: { $ifNull: ['$keys.last_used_at', null] },
        revoked_at: { $ifNull: ['$keys.revoked_at', null] },
      },
    },
    { $sort: { created_at: -1, key_id: 1 } },
    { $skip: skip },
    { $limit: limit },
    {
      $lookup: {
        from: 'users',
        localField: 'account_email',
        foreignField: 'email',
        pipeline: [
          { $project: { _id: 0, plan: 1, developer_api_access: 1 } },
          { $limit: 1 },
        ],
        as: 'account',
      },
    },
    {
      $set: {
        plan: { $ifNull: [{ $first: '$account.plan' }, null] },
        developer_api_access: { $eq: [{ $first: '$account.developer_api_access' }, true] },
      },
    },
    { $unset: 'account' },
  ]).toArray();
}

export async function findDeveloperKeyByHash(hash) {
  if (typeof hash !== 'string' || !hash) return null;
  const collection = (await getDb()).collection(COLLECTION);
  const document = await collection.findOne(
    { $or: [{ hash }, { 'history.hash': hash }] },
    { projection: { ...RECORD_PROJECTION, history: { $elemMatch: { hash } } } },
  );
  if (!document) return null;
  const { history, ...current } = document;
  return current.hash === hash ? current : { ...current, ...history[0] };
}

export async function revokeDeveloperKey({ accountEmail, keyId }) {
  const filter = activeKeyFilter(keyId);
  if (accountEmail !== null) filter.account_email = normalizeEmail(accountEmail);
  const collection = (await getDb()).collection(COLLECTION);
  return collection.findOneAndUpdate(
    filter,
    { $set: { revoked_at: new Date() }, $unset: { active_slot: '' } },
    { returnDocument: 'after', projection: RECORD_PROJECTION },
  );
}

export async function rotateDeveloperKey({ accountEmail, keyId }) {
  const filter = { ...activeKeyFilter(keyId), account_email: normalizeEmail(accountEmail) };
  const key = generateApiKey();
  const replacement = keyMaterial(key);
  const collection = (await getDb()).collection(COLLECTION);
  // Update the same slot and mark the old key revoked in a single document write.
  const previous = await collection.findOneAndUpdate(
    filter,
    [{
      $set: {
        ...replacement,
        history: {
          $concatArrays: [
            { $ifNull: ['$history', []] },
            [{
              key_id: '$key_id',
              prefix: '$prefix',
              hash: '$hash',
              created_at: '$created_at',
              last_used_at: '$last_used_at',
              revoked_at: replacement.created_at,
            }],
          ],
        },
      },
    }],
    { returnDocument: 'before', projection: RECORD_PROJECTION },
  );
  return previous && { key, record: { ...previous, ...replacement }, previousHash: previous.hash };
}

export async function touchDeveloperKeyLastUsed(keyId, usedAt) {
  const collection = (await getDb()).collection(COLLECTION);
  await collection.updateOne({ key_id: keyId }, { $max: { last_used_at: usedAt } });
}

export async function ensureDeveloperApiKeyIndexes() {
  const collection = (await getDb()).collection(COLLECTION);
  await Promise.all([
    collection.createIndex({ hash: 1 }, { unique: true }),
    collection.createIndex({ account_email: 1, created_at: -1 }),
    collection.createIndex({ key_id: 1 }, { unique: true }),
    collection.createIndex({ 'history.hash': 1 }),
    collection.createIndex({ account_email: 1, active_slot: 1 }, {
      unique: true,
      partialFilterExpression: { active_slot: { $exists: true } },
    }),
  ]);
}
