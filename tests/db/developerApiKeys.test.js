import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { getDb, mockCollection } = vi.hoisted(() => ({
  getDb: vi.fn(),
  mockCollection: {
    createIndex: vi.fn(),
    aggregate: vi.fn(),
    distinct: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
    findOneAndUpdate: vi.fn(),
    insertOne: vi.fn(),
  },
}));

vi.mock('../../src/db/client.js', () => ({ getDb }));
vi.mock('../../src/config.js', () => ({
  config: { developerKeyPepper: 'developer API test-only secret pepper' },
}));

import { hashApiKey } from '../../src/developer/apiKeys.js';
import { MAX_ACTIVE_KEYS } from '../../src/developer/limits.js';
import {
  createDeveloperKey,
  archiveLegacyDeveloperKeyPage,
  encodeDeveloperKeyCursor,
  parseDeveloperKeyCursor,
  ensureDeveloperApiKeyIndexes,
  findDeveloperKeyByHash,
  listAdminDeveloperKeys,
  listDeveloperKeys,
  revokeDeveloperKey,
  rotateDeveloperKey,
} from '../../src/db/developerApiKeys.js';

const collectionName = 'developer_api_keys';
const accountEmail = 'owner@example.org';
const keyId = 'key-id';
const existingKey = {
  key_id: keyId,
  account_email: accountEmail,
  name: '$Billing',
  prefix: 'aim_live_abc',
  hash: 'test-key-hash',
  scopes: ['embeddings'],
  created_at: new Date('2026-01-01'),
  last_used_at: new Date('2026-01-02'),
  revoked_at: null,
};

describe('developer API key store', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getDb.mockResolvedValue({ collection: vi.fn().mockReturnValue(mockCollection),
      client: { withSession: callback => callback({ withTransaction: apply => apply() }) },
    });
    mockCollection.distinct.mockResolvedValue([]);
    mockCollection.insertOne.mockResolvedValue({ acknowledged: true });
  });

  it('returns the key once and stores only its hash and display prefix', async () => {
    const { key, record } = await createDeveloperKey({
      accountEmail: accountEmail.toUpperCase(), name: '  Production  ',
    });
    expect(record).toEqual({
      key_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
      account_email: accountEmail,
      name: 'Production',
      prefix: key.slice(0, 12),
      hash: hashApiKey(key),
      scopes: ['chat', 'embeddings'],
      created_at: expect.any(Date),
      last_used_at: null,
      revoked_at: null,
    });
    expect(mockCollection.insertOne).toHaveBeenCalledWith(expect.objectContaining(record));
    expect(JSON.stringify(mockCollection.insertOne.mock.calls)).not.toContain(key);
  });

  it('rejects empty and overlong trimmed names before touching storage', async () => {
    for (const name of ['   ', 'a'.repeat(65)]) {
      await expect(createDeveloperKey({ accountEmail, name })).rejects.toThrow();
    }
    expect(getDb).not.toHaveBeenCalled();
  });

  it('allows at most ten active keys per account and reuses a revoked slot', async () => {
    const allSlots = Array.from({ length: MAX_ACTIVE_KEYS }, (_, slot) => slot);
    mockCollection.distinct.mockResolvedValueOnce(allSlots).mockResolvedValueOnce(allSlots.slice(1));

    await expect(createDeveloperKey({ accountEmail, name: 'Limit' })).rejects.toMatchObject({ code: 'KEY_LIMIT' });
    expect(mockCollection.insertOne).not.toHaveBeenCalled();
    await expect(createDeveloperKey({ accountEmail, name: 'Revoked slot' })).resolves.toMatchObject({ key: expect.any(String) });
    expect(mockCollection.distinct).toHaveBeenCalledWith(
      'active_slot', { account_email: accountEmail, active_slot: { $exists: true } },
    );
    expect(mockCollection.insertOne).toHaveBeenCalledWith(expect.objectContaining({ active_slot: 0 }));
  });

  it('tries another slot after a concurrent creation and propagates unrelated duplicate errors', async () => {
    const slotTaken = Object.assign(new Error('slot taken'), {
      code: 11000, keyPattern: { account_email: 1, active_slot: 1 },
    });
    const hashConflict = Object.assign(new Error('hash conflict'), { code: 11000, keyPattern: { hash: 1 } });
    mockCollection.distinct.mockResolvedValueOnce([]).mockResolvedValue([0]);
    mockCollection.insertOne.mockRejectedValueOnce(slotTaken);
    await createDeveloperKey({ accountEmail, name: 'Production' });
    expect(mockCollection.insertOne.mock.calls.map(([record]) => record.active_slot)).toEqual([0, 1]);
    mockCollection.insertOne.mockRejectedValueOnce(hashConflict);
    await expect(createDeveloperKey({ accountEmail, name: 'Unrelated failure' })).rejects.toBe(hashConflict);
  });

  it('bounds current, archived and legacy branches before merging and projects away hashes', async () => {
    const { hash, ...current } = existingKey;
    mockCollection.aggregate.mockReturnValue({ toArray: async () => [current] });
    expect(await listDeveloperKeys(accountEmail.toUpperCase(), { limit: 3 })).toEqual([current]);
    const [pipeline, opts] = mockCollection.aggregate.mock.calls[0];
    expect(pipeline[0]).toEqual({ $match: { $and: [{ account_email: accountEmail }, {}, {}] } });
    expect(pipeline[2]).toEqual({ $limit: 3 });
    expect(pipeline[3].$project).not.toHaveProperty('hash');
    expect(pipeline[4].$unionWith.coll).toBe('developer_api_key_history');
    expect(pipeline.at(-1)).toEqual({ $limit: 3 });
    expect(opts.readConcern).toEqual({ level: 'majority' });
  });

  it('selects only active owner metadata for entitlement recovery', async () => {
    mockCollection.find.mockReturnValue({ toArray: async () => [] });
    await expect(listDeveloperKeys(accountEmail, { activeOnly: true })).resolves.toEqual([]);
    expect(mockCollection.find).toHaveBeenCalledWith({ account_email: accountEmail, revoked_at: null }, {
      projection: { _id: 0, key_id: 1, name: 1, prefix: 1, scopes: 1, created_at: 1, last_used_at: 1, revoked_at: 1 },
    });
  });

  it('revokes only an active key belonging to the account, with an explicit admin override', async () => {
    mockCollection.findOneAndUpdate.mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...existingKey, revoked_at: new Date() });
    expect(await revokeDeveloperKey({ accountEmail: 'other@example.org', keyId })).toBeNull();
    expect(mockCollection.findOneAndUpdate).toHaveBeenNthCalledWith(
      1,
      { account_email: 'other@example.org', key_id: keyId, revoked_at: null },
      { $set: { revoked_at: expect.any(Date) }, $unset: { active_slot: '' } },
      expect.objectContaining({ returnDocument: 'after' }),
    );
    expect(await revokeDeveloperKey({ accountEmail: null, keyId })).toMatchObject({
      hash: existingKey.hash, revoked_at: expect.any(Date),
    });
    expect(mockCollection.findOneAndUpdate).toHaveBeenNthCalledWith(
      2,
      { key_id: keyId, revoked_at: null },
      expect.any(Object),
      expect.any(Object),
    );
  });

  it('rotates and archives in one Mongo transaction without growing the inline document', async () => {
    mockCollection.findOneAndUpdate.mockResolvedValue(existingKey);
    const { key, record, previousHash } = await rotateDeveloperKey({ accountEmail, keyId });
    expect(record).toMatchObject({
      name: existingKey.name, scopes: existingKey.scopes, hash: hashApiKey(key), revoked_at: null, last_used_at: null,
    });
    expect(record.key_id).not.toBe(keyId);
    expect(previousHash).toBe(existingKey.hash);
    expect(mockCollection.findOneAndUpdate).toHaveBeenCalledOnce();
    expect(mockCollection.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ account_email: accountEmail, key_id: keyId, revoked_at: null }),
      { $set: expect.objectContaining({ hash: record.hash }) },
      expect.objectContaining({ returnDocument: 'before', session: expect.any(Object) }),
    );
    expect(mockCollection.findOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty('history');
    expect(mockCollection.insertOne).toHaveBeenCalledExactlyOnceWith({
      ...existingKey, _id: existingKey.key_id, revoked_at: expect.any(Date),
    }, expect.objectContaining({ session: expect.any(Object) }));
    expect(JSON.stringify(mockCollection.findOneAndUpdate.mock.calls)).not.toContain(key);
  });

  it('indexes current IDs, current and rotated hashes, account listing and active slots', async () => {
    await ensureDeveloperApiKeyIndexes();
    expect(mockCollection.createIndex).toHaveBeenCalledWith({ hash: 1 }, { unique: true });
    expect(mockCollection.createIndex).toHaveBeenCalledWith({ key_id: 1 }, { unique: true });
    expect(mockCollection.createIndex).toHaveBeenCalledWith({ account_email: 1, created_at: -1, key_id: 1 });
    expect(mockCollection.createIndex).toHaveBeenCalledWith({ 'history.hash': 1 });
    expect(mockCollection.createIndex).toHaveBeenCalledWith({ account_email: 1, active_slot: 1 }, {
      unique: true, partialFilterExpression: { active_slot: { $exists: true } },
    });
  });
});

const uri = process.env.GATEWAY_TEST_MONGO_URL;
describe.skipIf(!uri)('developer API key concurrency with disposable MongoDB replica set', () => {
  let client;
  let db;
  const issue = (email, name = 'Production') => createDeveloperKey({ accountEmail: email, name });

  beforeAll(async () => {
    const url = new URL(uri);
    if (url.hostname !== '127.0.0.1' || !url.port) throw new Error('Use a dedicated loopback MongoDB fixture');
    client = await new MongoClient(uri).connect();
    db = client.db('developer_key_test_' + randomUUID());
    getDb.mockResolvedValue(db);
    await ensureDeveloperApiKeyIndexes();
  });

  beforeEach(() => {
    getDb.mockResolvedValue(db);
  });

  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it('paginates logical keys across accounts and joins only stored account metadata', async () => {
    const premiumEmail = 'beta@example.org';
    const freeEmail = 'free@example.org';
    const legacyEmail = 'legacy@example.org';
    await db.collection('users').insertMany([
      { email: premiumEmail, plan: 'premium', developer_api_access: true, previous_otp: 'test-only-otp' },
      { email: freeEmail, plan: 'free', developer_api_access: true },
      { email: legacyEmail, plan: 'free' },
    ]);
    const { record: original } = await issue(premiumEmail, 'Rotating key');
    const { record: replacement } = await rotateDeveloperKey({ accountEmail: premiumEmail, keyId: original.key_id });
    const { record: revoked } = await issue(freeEmail);
    await revokeDeveloperKey({ accountEmail: freeEmail, keyId: revoked.key_id });
    const { record: orphan } = await issue('orphan@example.org');
    const { record: legacy } = await issue(legacyEmail);

    const col = db.collection(collectionName);
    const at = day => new Date('2026-01-0' + day + 'T00:00:00Z');
    await Promise.all([
      col.updateOne({ key_id: replacement.key_id }, {
        $set: { created_at: at(4) },
      }),
      db.collection('developer_api_key_history').updateOne({ _id: original.key_id },
        { $set: { created_at: at(2), revoked_at: at(4) } }),
      col.updateOne({ key_id: revoked.key_id }, { $set: { created_at: at(3), revoked_at: at(5) } }),
      col.updateOne({ key_id: orphan.key_id }, { $set: { created_at: at(1) } }),
      col.updateOne({ key_id: legacy.key_id }, { $set: { created_at: at(1) } }),
    ]);

    const firstPage = await listAdminDeveloperKeys({ limit: 2, skip: 0 });
    expect(firstPage.map(row => row.key_id)).toEqual([replacement.key_id, revoked.key_id]);
    expect(firstPage[1]).toMatchObject({ plan: 'free', developer_api_access: true, revoked_at: at(5) });
    const secondPage = await listAdminDeveloperKeys({ limit: 3, skip: 2 });
    expect(secondPage.map(row => row.key_id)).toEqual([original.key_id, ...[orphan.key_id, legacy.key_id].sort()]);
    expect(secondPage.find(row => row.key_id === orphan.key_id)).toMatchObject({ plan: null, developer_api_access: false });
    expect(secondPage.find(row => row.key_id === legacy.key_id)).toMatchObject({ plan: 'free', developer_api_access: false });
    expect(await listAdminDeveloperKeys({ email: premiumEmail.toUpperCase(), limit: 2, skip: 1 })).toEqual([{
      key_id: original.key_id,
      account_email: premiumEmail,
      name: original.name,
      prefix: original.prefix,
      scopes: original.scopes,
      created_at: at(2),
      last_used_at: null,
      revoked_at: at(4),
      plan: 'premium',
      developer_api_access: true,
    }]);
    for (const row of [...firstPage, ...secondPage]) {
      expect(Object.keys(row).sort()).toEqual([
        'account_email', 'created_at', 'developer_api_access', 'key_id', 'last_used_at',
        'name', 'plan', 'prefix', 'revoked_at', 'scopes',
      ]);
    }
  });


  it('moves legacy versions in bounded transactions and keeps cursors stable during migration', async () => {
    const email = 'archive-migration@example.invalid';
    const { record } = await issue(email);
    const created_at = new Date('2025-01-01T00:00:00Z');
    const revoked_at = new Date('2025-02-01T00:00:00Z');
    const history = Array.from({ length: 60 }, (_, i) => ({
      key_id: 'legacy-fixture-' + String(i).padStart(2, '0'), hash: 'synthetic-legacy-hash-' + i,
      prefix: 'fixture', created_at, revoked_at, last_used_at: null,
    }));
    const current = db.collection(collectionName);
    await current.updateOne({ key_id: record.key_id }, { $set: { history } });
    const first = await listDeveloperKeys(email, { historyOnly: true, limit: 7 });
    expect(first.map(key => key.key_id)).toEqual(history.slice(0, 7).map(row => row.key_id));
    const cursor = parseDeveloperKeyCursor(encodeDeveloperKeyCursor(first.at(-1)));
    expect(await archiveLegacyDeveloperKeyPage()).toEqual({ moved: 25, retry: 0 });
    expect((await current.findOne({ key_id: record.key_id })).history).toHaveLength(35);
    const next = await listDeveloperKeys(email, { historyOnly: true, cursor, limit: 7 });
    expect(next.map(key => key.key_id)).toEqual(history.slice(7, 14).map(row => row.key_id));
    expect((await findDeveloperKeyByHash(history[0].hash)).revoked_at).toEqual(revoked_at);
    expect(await archiveLegacyDeveloperKeyPage()).toEqual({ moved: 25, retry: 0 });
    expect(await archiveLegacyDeveloperKeyPage()).toEqual({ moved: 10, retry: 0 });
    expect(await archiveLegacyDeveloperKeyPage()).toEqual({ moved: 0, retry: 0 });
    expect((await current.findOne({ key_id: record.key_id })).history).toHaveLength(0);
    expect(await db.collection('developer_api_key_history').countDocuments({ account_email: email })).toBe(60);
  });

  it('allows only ten concurrent creates, even for the same email in different cases', async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) =>
      issue(i % 2 === 0 ? accountEmail : accountEmail.toUpperCase(), `Key ${i}`),
    ));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(10);
    expect(results.filter(result => result.status === 'rejected').map(result => result.reason.code))
      .toEqual(Array(10).fill('KEY_LIMIT'));
    expect(await listDeveloperKeys(accountEmail)).toHaveLength(10);
    const [{ value: { record } }] = results.filter(result => result.status === 'fulfilled');
    expect(await revokeDeveloperKey({ accountEmail: 'other@example.org', keyId: record.key_id })).toBeNull();
    expect(await revokeDeveloperKey({ accountEmail: null, keyId: record.key_id })).toMatchObject({ revoked_at: expect.any(Date) });
    await issue(accountEmail);
    expect((await listDeveloperKeys(accountEmail)).filter(key => !key.revoked_at)).toHaveLength(10);
  });

  it('rotates once at capacity and retains only revoked metadata for the old key', async () => {
    const email = 'rotate@example.org';
    const existing = await Promise.all(Array.from({ length: 10 }, () => issue(email, '$Production')));
    const { key, record } = existing[0];
    const lastUsedAt = new Date();
    await db.collection(collectionName).updateOne({ key_id: record.key_id }, { $set: { last_used_at: lastUsedAt } });
    const outcomes = await Promise.all(Array.from({ length: 4 }, () =>
      rotateDeveloperKey({ accountEmail: email, keyId: record.key_id }),
    ));
    const winners = outcomes.filter(Boolean);
    expect(winners).toHaveLength(1);
    const [rotated] = winners;
    expect(rotated.previousHash).toBe(record.hash);
    expect(rotated.record).toMatchObject({ name: record.name, scopes: record.scopes, last_used_at: null });
    expect(await findDeveloperKeyByHash(record.hash)).toEqual({
      ...record, last_used_at: lastUsedAt, revoked_at: rotated.record.created_at,
    });
    expect(await findDeveloperKeyByHash(rotated.record.hash)).toEqual(rotated.record);
    expect(await findDeveloperKeyByHash('unknown-hash')).toBeNull();
    expect(await revokeDeveloperKey({ accountEmail: email, keyId: record.key_id })).toBeNull();
    const listed = await listDeveloperKeys(email);
    expect(listed).toHaveLength(11);
    expect(listed.filter(item => !item.revoked_at)).toHaveLength(10);
    expect(listed.find(item => item.key_id === record.key_id)).toMatchObject({ revoked_at: expect.any(Date) });
    expect(listed.every(item => !Object.hasOwn(item, 'hash'))).toBe(true);
    const stored = JSON.stringify(await db.collection(collectionName).find({ account_email: email }).toArray());
    expect(stored).not.toContain(key);
    expect(stored).not.toContain(rotated.key);
  });

  it('keeps the cap and a single successor when create, revoke and rotate race', async () => {
    const email = 'mixed@example.org';
    const existing = await Promise.all(Array.from({ length: 10 }, () => issue(email)));
    const keyId = existing[0].record.key_id;
    const [rotate, revoke, ...created] = await Promise.allSettled([
      rotateDeveloperKey({ accountEmail: email, keyId }),
      revokeDeveloperKey({ accountEmail: email, keyId }),
      ...Array.from({ length: 8 }, () => issue(email)),
    ]);
    expect(rotate.status).toBe('fulfilled');
    expect(revoke.status).toBe('fulfilled');
    expect([rotate.value, revoke.value].filter(Boolean)).toHaveLength(1);
    const acceptedCreates = created.filter(result => result.status === 'fulfilled');
    expect(acceptedCreates.length).toBeLessThanOrEqual(revoke.value ? 1 : 0);
    expect(created.filter(result => result.status === 'rejected').every(result => result.reason.code === 'KEY_LIMIT')).toBe(true);
    expect((await listDeveloperKeys(email)).filter(record => !record.revoked_at)).toHaveLength(
      10 - Number(Boolean(revoke.value)) + acceptedCreates.length,
    );
  });
});
