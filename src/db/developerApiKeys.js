import { randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { generateApiKey, hashApiKey } from '../developer/apiKeys.js';
import { MAX_ACTIVE_KEYS } from '../developer/limits.js';
import { getDb } from './client.js';

const COLLECTION = 'developer_api_keys';
const ARCHIVE = 'developer_api_key_history';
const TX = { readConcern: { level: 'snapshot' }, readPreference: 'primary', writeConcern: { w: 'majority' }, timeoutMS: 15_000 };
const READ = { readConcern: { level: 'majority' }, readPreference: 'primary', timeoutMS: 5_000 };
const ORDER = { created_at: -1, key_id: 1 };
const PUBLIC_PROJECTION = { _id: 0, account_email: 1, key_id: 1, name: 1, prefix: 1, scopes: 1, created_at: 1, last_used_at: 1, revoked_at: 1 };

export function encodeDeveloperKeyCursor(row) {
  return Buffer.from(JSON.stringify([new Date(row.created_at).toISOString(), row.key_id]), 'utf8').toString('base64url');
}

export function parseDeveloperKeyCursor(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(value)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!Array.isArray(decoded) || decoded.length !== 2) return null;
    const [date, keyId] = decoded;
    const createdAt = new Date(date);
    if (typeof date !== 'string' || createdAt.toISOString() !== date ||
        typeof keyId !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(keyId)) return null;
    return { createdAt, keyId };
  } catch { return null; }
}

function cursorFilter(cursor) {
  return cursor ? { $or: [
    { created_at: { $lt: cursor.createdAt } },
    { created_at: cursor.createdAt, key_id: { $gt: cursor.keyId } },
  ] } : {};
}

function versionPipeline({ filter, currentFilter, limit, skip, cursor }) {
  const sourceLimit = skip + limit;
  const after = cursorFilter(cursor);
  const bounded = [{ $sort: ORDER }, { $limit: sourceLimit }, { $project: PUBLIC_PROJECTION }];
  return [
    { $match: { $and: [filter, currentFilter ?? {}, after] } }, ...bounded,
    { $unionWith: { coll: ARCHIVE, pipeline: [{ $match: { $and: [filter, after] } }, ...bounded] } },
    // Old documents remain visible while their immutable versions move into
    // indexed archive rows. No new inline history is added by this writer.
    { $unionWith: { coll: COLLECTION, pipeline: [
      { $match: { ...filter, 'history.0': { $exists: true } } },
      { $unwind: '$history' },
      { $replaceWith: { $mergeObjects: [
        { account_email: '$account_email', name: '$name', scopes: '$scopes' }, '$history',
      ] } },
      ...(Object.keys(after).length ? [{ $match: after }] : []),
      ...bounded,
    ] } },
    { $sort: ORDER }, { $skip: skip }, { $limit: limit },
  ];
}

function versionOptions({ limit = 50, skip = 0 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 101 || !Number.isSafeInteger(skip) || skip < 0 || skip > 10_000) {
    throw new TypeError('Invalid developer-key page size');
  }
  return { limit, skip };
}
const ACTIVE_SLOTS = Array.from({ length: MAX_ACTIVE_KEYS }, (_, slot) => slot);
const RECORD_PROJECTION = {
  _id: 0,
  key_id: 1,
  account_email: 1,
  account_id: 1,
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

async function fenceAccountWriter(db, session, accountId, email) {
  const ids = ObjectId.isValid(accountId) ? [new ObjectId(accountId), accountId] : [accountId];
  const account = await db.collection('users').updateOne({
    _id: { $in: ids }, email, status: 'active',
  }, { $inc: { credential_epoch: 1 } }, { session, collation: { locale: 'en', strength: 2 } });
  if (!account.acknowledged || account.matchedCount !== 1) throw new Error('Developer API account changed before key issuance');
}

function accountKeyFilter(accountId, retired) {
  if (!accountId) return {};
  return retired ? { account_id: accountId } : { $or: [{ account_id: accountId }, { account_id: null }] };
}

export async function createDeveloperKey({ accountEmail, accountId, name, scopes = ['chat', 'embeddings'] }) {
  const email = normalizeEmail(accountEmail);
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (!trimmedName || trimmedName.length > 64) throw new TypeError('name must be 1 to 64 characters');
  const key = generateApiKey();
  const record = {
    ...keyMaterial(key),
    account_email: email,
    ...(accountId && { account_id: accountId }),
    name: trimmedName,
    scopes,
    revoked_at: null,
  };
  const db = await getDb();
  const collection = db.collection(COLLECTION);
  if (accountId) return db.client.withSession(session => session.withTransaction(async () => {
    await fenceAccountWriter(db, session, accountId, email);
    const occupied = new Set(await collection.distinct('active_slot', {
      account_email: email, active_slot: { $exists: true },
    }, { session }));
    const slot = ACTIVE_SLOTS.find(candidate => !occupied.has(candidate));
    if (slot === undefined) throw Object.assign(new Error('Account has reached its active developer API key limit'), { code: 'KEY_LIMIT' });
    const inserted = await collection.insertOne({ ...record, active_slot: slot }, { session });
    if (!inserted.acknowledged) throw new Error('Developer API key issuance not confirmed');
    return { key, record };
  }, TX));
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

export async function listDeveloperKeys(accountEmail, { activeOnly = false, historyOnly = false, cursor, limit = 50, accountId, retired } = {}) {
  const filter = { account_email: normalizeEmail(accountEmail), ...accountKeyFilter(accountId, retired) };
  const collection = (await getDb()).collection(COLLECTION);
  if (activeOnly) return collection.find({ ...filter, revoked_at: null }, {
    projection: { _id: 0, key_id: 1, name: 1, prefix: 1, scopes: 1, created_at: 1, last_used_at: 1, revoked_at: 1 },
  }).toArray();
  return collection.aggregate(versionPipeline({
    ...versionOptions({ limit }), filter, cursor, currentFilter: historyOnly ? { revoked_at: { $ne: null } } : {},
  }), READ).toArray();
}

export async function listAdminDeveloperKeys({ email, limit, skip, cursor }) {
  const filter = email === undefined ? {} : { account_email: normalizeEmail(email) };
  const collection = (await getDb()).collection(COLLECTION);
  return collection.aggregate([
    ...versionPipeline({ ...versionOptions({ limit, skip }), filter, cursor }),
    { $lookup: {
      from: 'users',
      localField: 'account_email',
      foreignField: 'email',
      pipeline: [{ $project: { _id: 0, plan: 1, developer_api_access: 1 } }, { $limit: 1 }],
      as: 'account',
    } },
    { $set: {
      plan: { $ifNull: [{ $first: '$account.plan' }, null] },
      developer_api_access: { $eq: [{ $first: '$account.developer_api_access' }, true] },
    } },
    { $unset: 'account' },
  ], READ).toArray();
}

export async function findDeveloperKeyByHash(hash) {
  if (typeof hash !== 'string' || !hash) return null;
  const db = await getDb();
  const document = await db.collection(COLLECTION).findOne(
    { $or: [{ hash }, { 'history.hash': hash }] },
    { projection: { ...RECORD_PROJECTION, history: { $elemMatch: { hash } } },
      readConcern: { level: 'majority' }, readPreference: 'primary', timeoutMS: 3_000 },
  );
  if (!document) return db.collection(ARCHIVE).findOne({ hash, revoked_at: { $type: 'date' } },
    { ...READ, projection: RECORD_PROJECTION });
  const { history, ...current } = document;
  return current.hash === hash ? current : history?.[0] ? { ...current, ...history[0] } : null;
}

export async function revokeDeveloperKey({ accountEmail, keyId, accountId, retired }) {
  const filter = { ...activeKeyFilter(keyId), ...accountKeyFilter(accountId, retired) };
  if (accountEmail !== null) filter.account_email = normalizeEmail(accountEmail);
  const collection = (await getDb()).collection(COLLECTION);
  return collection.findOneAndUpdate(
    filter,
    { $set: { revoked_at: new Date() }, $unset: { active_slot: '' } },
    { returnDocument: 'after', projection: RECORD_PROJECTION, writeConcern: { w: 'majority' } },
  );
}

export async function rotateDeveloperKey({ accountEmail, keyId, accountId, retired }) {
  const filter = { ...activeKeyFilter(keyId), account_email: normalizeEmail(accountEmail), ...accountKeyFilter(accountId, retired) };
  const key = generateApiKey();
  const replacement = keyMaterial(key);
  const db = await getDb();
  const previous = await db.client.withSession(session => session.withTransaction(async () => {
    if (accountId) await fenceAccountWriter(db, session, accountId, filter.account_email);
    const current = await db.collection(COLLECTION).findOneAndUpdate(filter, {
      $set: { ...replacement, ...(accountId && { account_id: accountId }) },
    },
      { session, returnDocument: 'before', projection: RECORD_PROJECTION });
    if (!current) return null;
    const archived = await db.collection(ARCHIVE).insertOne({
      ...current, _id: current.key_id, revoked_at: replacement.created_at,
    }, { session });
    if (!archived.acknowledged) throw new Error('Developer key history not acknowledged');
    return current;
  }, TX));
  return previous && { key, record: { ...previous, ...replacement, ...(accountId && { account_id: accountId }) }, previousHash: previous.hash };
}

export async function archiveLegacyDeveloperKeyPage({ now = new Date() } = {}) {
  const db = await getDb();
  const live = db.collection(COLLECTION);
  const filter = { 'history.0': { $exists: true },
    $or: [{ archive_retry_at: { $exists: false } }, { archive_retry_at: { $lte: now } }] };
  const heads = await live.find(filter, { ...READ, projection: { _id: 1 } }).sort({ _id: 1 }).limit(10).toArray();
  const report = { moved: 0, retry: 0 };
  for (const { _id } of heads) {
    try {
      report.moved += await db.client.withSession(session => session.withTransaction(async () => {
        const document = await live.findOne({ _id }, { session, projection: {
          account_email: 1, account_id: 1, name: 1, scopes: 1, history: { $slice: 25 },
        } });
        if (!document?.history?.length) return 0;
        if (document.history.some(row => typeof row.key_id !== 'string' || typeof row.hash !== 'string' ||
          !(row.created_at instanceof Date) || !(row.revoked_at instanceof Date))) {
          throw new Error('Legacy developer key history needs review');
        }
        const copies = await db.collection(ARCHIVE).bulkWrite(document.history.map(version => ({ updateOne: {
          filter: { _id: version.key_id, account_email: document.account_email, hash: version.hash },
          update: { $setOnInsert: {
            ...version, account_email: document.account_email, name: document.name, scopes: document.scopes,
          } }, upsert: true,
        } })), { session });
        if (!copies.isOk()) throw new Error('Developer key history archival not acknowledged');
        const removed = await live.updateOne({ _id }, {
          $pull: { history: { key_id: { $in: document.history.map(item => item.key_id) } } },
          $unset: { archive_retry_at: '' },
        }, { session });
        if (!removed.acknowledged || removed.matchedCount !== 1) throw new Error('Inline key history move not confirmed');
        return document.history.length;
      }, TX));
    } catch {
      report.retry++;
      await live.updateOne({ _id }, { $set: { archive_retry_at: new Date(now.getTime() + 5 * 60_000) } },
        { writeConcern: { w: 'majority' }, timeoutMS: 5000 }).catch(() => {});
    }
  }
  return report;
}

export function startDeveloperKeyArchival({ run = archiveLegacyDeveloperKeyPage, log = console } = {}) {
  let active;
  const tick = () => {
    if (active) return;
    active = Promise.resolve().then(run)
      .then(report => { if (report.retry) log.warn({ report }, 'Legacy developer key history needs review'); })
      .catch(() => log.warn('Developer key history archival temporarily unavailable'))
      .finally(() => { active = null; });
  };
  tick();
  const timer = setInterval(tick, 30_000);
  timer.unref?.();
  return async () => { clearInterval(timer); await active; };
}

export async function touchDeveloperKeyLastUsed(keyId, usedAt) {
  const collection = (await getDb()).collection(COLLECTION);
  await collection.updateOne({ key_id: keyId }, { $max: { last_used_at: usedAt } });
}

export async function ensureDeveloperApiKeyIndexes() {
  const db = await getDb();
  const collection = db.collection(COLLECTION);
  const archives = db.collection(ARCHIVE);
  await Promise.all([
    collection.createIndex({ hash: 1 }, { unique: true }),
    collection.createIndex({ account_email: 1, created_at: -1, key_id: 1 }),
    collection.createIndex({ created_at: -1, key_id: 1 }),
    collection.createIndex({ archive_retry_at: 1, _id: 1 }, { partialFilterExpression: { 'history.0': { $exists: true } } }),
    archives.createIndex({ hash: 1 }, { unique: true }),
    archives.createIndex({ account_email: 1, created_at: -1, key_id: 1 }),
    archives.createIndex({ created_at: -1, key_id: 1 }),
    collection.createIndex({ key_id: 1 }, { unique: true }),
    collection.createIndex({ 'history.hash': 1 }),
    collection.createIndex({ account_email: 1, active_slot: 1 }, {
      unique: true,
      partialFilterExpression: { active_slot: { $exists: true } },
    }),
  ]);
}
