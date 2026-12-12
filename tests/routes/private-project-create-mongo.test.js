import { randomBytes } from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import {
  createPrivateProjectScopeReader, PROJECT_SCOPE_COLLECTION,
  PROJECT_SCOPE_LIMIT, normalizeProjectDisplayName,
} from '../../src/db/privateProjectScopes.js';
import { preparePrivateProjectScopeCreation } from '../../src/db/privateProjectScopeCreation.js';

const uri = process.env.PROJECT_SCOPE_TEST_MONGO_URI;

it('validates a case-preserved display name as bounded safe plain text', () => {
  expect(normalizeProjectDisplayName('  मेरा ProJect 👩‍💻  ')).toBe('मेरा ProJect 👩‍💻');
  expect(normalizeProjectDisplayName('é'.repeat(60))).toHaveLength(60);
  for (const value of [null, '', '  ', 'A\u202EB', 'A\nB', '\ud800', 'é'.repeat(61)]) {
    expect(normalizeProjectDisplayName(value)).toBeNull();
  }
});

async function withDatabase(run) {
  // Deliberately reject credentials, connection options, and all external hosts.
  if (!/^mongodb:\/\/127\.0\.0\.1:\d{1,5}$/.test(uri ?? '')) throw new Error('This suite requires a disposable loopback MongoDB');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5_000 });
  const db = client.db('private_project_scope_test_' + randomBytes(12).toString('hex'));
  try { await run(db); } finally {
    try { await db.dropDatabase(); } finally { await client.close(); }
  }
}

describe.skipIf(!uri)('project metadata creation on disposable Mongo', () => {
  it('enforces the owner cap under 48 concurrent creates while allowing independent owners', async () => withDatabase(async db => {
    const [one,two] = await Promise.all([preparePrivateProjectScopeCreation(db),preparePrivateProjectScopeCreation(db)]);
    const [a,b]=[new ObjectId(),new ObjectId()];
    const writes = await Promise.allSettled(Array.from({length:48},(_,i)=>
      (i % 2 ? one : two).create({accountId:a,displayName:'  NaMe '+i+'  '})));
    const created = writes.flatMap(item => item.status === 'fulfilled' ? [item.value] : []);
    expect(created).toHaveLength(PROJECT_SCOPE_LIMIT);
    expect(writes.filter(item => item.status==='rejected').map(item=>item.reason.code)).toEqual(
      Array(48-PROJECT_SCOPE_LIMIT).fill('PROJECT_LIMIT'));
    expect(new Set(created.map(item=>item.workspaceId)).size).toBe(PROJECT_SCOPE_LIMIT);
    expect(created.every(item => /^[a-f0-9]{24}$/.test(item.workspaceId) && /^NaMe \d+$/.test(item.displayName))).toBe(true);
    const collection = db.collection(PROJECT_SCOPE_COLLECTION);
    const scopes = createPrivateProjectScopeReader(collection);
    expect(await scopes.list({accountId:b})).toEqual([]);
    expect(await scopes.authorize({accountId:b,workspaceId:created[0].workspaceId})).toBeNull();
    const independentlyCreated = await one.create({accountId:b,displayName:created[0].displayName});
    expect(await scopes.list({accountId:b})).toEqual([independentlyCreated]);
    expect(await scopes.authorize({accountId:a,workspaceId:independentlyCreated.workspaceId})).toBeNull();
    expect(await scopes.authorize({accountId:a,workspaceId:created[0].workspaceId})).toEqual({
      ownerId:a.toHexString(),workspaceId:created[0].workspaceId,
    });
    expect(new Set((await scopes.list({accountId:a})).map(item=>item.displayName))).toEqual(
      new Set(created.map(item=>item.displayName)));
    expect(await collection.countDocuments({owner_id:a.toHexString()})).toBe(16);
    await collection.updateOne({owner_id:a.toHexString(),workspace_id:created[0].workspaceId},{$set:{status:'archived'}});
    expect(await scopes.authorize({accountId:a,workspaceId:created[0].workspaceId})).toBeNull();
    expect((await scopes.list({accountId:a}))).toHaveLength(15);
    await expect(one.create({accountId:a,displayName:'Archived still counts'})).rejects.toMatchObject({code:'PROJECT_LIMIT'});
    expect(await db.listCollections({}, {nameOnly:true}).toArray()).toEqual([
      expect.objectContaining({name:PROJECT_SCOPE_COLLECTION}),
    ]);
  }),20_000);

  it('refuses schema drift, invalid metadata and bypass inserts; never modifies a pre-existing collection', async () => withDatabase(async db => {
    await db.createCollection(PROJECT_SCOPE_COLLECTION);
    await expect(preparePrivateProjectScopeCreation(db)).rejects.toMatchObject({code:'INCOMPATIBLE_COLLECTION'});
    expect((await db.collection(PROJECT_SCOPE_COLLECTION).listIndexes().toArray()).map(item=>item.name)).toEqual(['_id_']);
    await db.collection(PROJECT_SCOPE_COLLECTION).drop();
    const writer = await preparePrivateProjectScopeCreation(db);
    await expect(writer.create({accountId:new ObjectId().toHexString(),displayName:'Good'})).rejects.toMatchObject({code:'INVALID_OWNER'});
    await expect(writer.create({accountId:new ObjectId(),displayName:'  '})).rejects.toMatchObject({code:'INVALID_NAME'});
    const a=new ObjectId();
    const created=await writer.create({accountId:a,displayName:'Kept CASE'});
    const coll=db.collection(PROJECT_SCOPE_COLLECTION);
    const unsafe = {owner_id:a.toHexString(),workspace_id:randomBytes(12).toString('hex'),status:'active',display_name:'Bypass'};
    await expect(coll.insertOne({...unsafe,slot:16})).rejects.toMatchObject({code:121});
    await expect(coll.insertOne({...unsafe,_id:new ObjectId(),slot:0})).rejects.toMatchObject({code:11000});
    await expect(coll.insertOne({...unsafe,_id:new ObjectId(),workspace_id:created.workspaceId,slot:1})).rejects.toMatchObject({code:11000});
    expect(await coll.countDocuments()).toBe(1);
  }),20_000);
});
