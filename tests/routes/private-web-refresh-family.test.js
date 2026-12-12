import { randomBytes, randomUUID } from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { createPrivateRefreshFamilyExperiment, PRIVATE_REFRESH_FAMILIES } from '../../src/auth/privateWebRefreshFamily.js';

const uri = process.env.PRIVATE_REFRESH_REVIEW_MONGO_URI;

it('does not instantiate a private refresh family by default',()=>{
  expect(createPrivateRefreshFamilyExperiment()).toBeNull();
  expect(()=>createPrivateRefreshFamilyExperiment({enabled:true})).toThrow('storage required');
});

async function withReplica(run) {
  if (!/^mongodb:\/\/127\.0\.0\.1:\d{1,5}(?:\?replicaSet=privateRefreshReview)?$/.test(uri ?? '')) {
    throw new Error('Only the disposable local replica is permitted');
  }
  const client=new MongoClient(uri,{serverSelectionTimeoutMS:5_000,retryWrites:false});
  const db=client.db('private_refresh_review_'+randomBytes(12).toString('hex'));
  try {
    const identity = await db.admin().command({hello:1});
    expect(identity.setName).toBe('privateRefreshReview');
    expect(identity.isWritablePrimary).toBe(true);
    await run(db);
  } finally {
    try { await db.dropDatabase(); } finally { await client.close(); }
  }
}

async function seed(db) {
  const account={ _id:new ObjectId(),email:randomBytes(8).toString('hex')+'@example.test',status:'active' };
  const installationId=randomUUID();
  await db.collection('users').insertOne(account);
  await db.collection('installations').insertOne({
    installation_id:installationId,account_email:account.email,product:'web',platform:'web',
    state:'active',revoked_at:null,project_account_id:account._id,
  });
  return { account,accountId:account._id,installationId };
}

describe.skipIf(!uri)('unwired private refresh CAS on a disposable replica',()=>{
  it('majority-commits exactly one successor, ignores stale tokens and honors owner-specific revocation',async()=>withReplica(async db=>{
    const who=await seed(db);
    const other=await seed(db);
    let now=Date.now();
    const family=createPrivateRefreshFamilyExperiment({enabled:true,database:async()=>db,clock:()=>now});
    const collection=db.collection(PRIVATE_REFRESH_FAMILIES);
    expect((await family.issue({accountId:other.accountId,installationId:who.installationId})).valid).toBe(false);
    const first=await family.issue(who);
    expect(first.valid).toBe(true);
    const raced=await Promise.all(Array.from({length:32},()=>family.rotate(first)));
    expect(raced.filter(result=>result.valid)).toHaveLength(1);
    const next=raced.find(result=>result.valid);
    const stored=await collection.findOne({_id:first.familyId});
    expect(stored.generation).toBe(1);
    expect(stored.account_id.equals(who.accountId)).toBe(true);
    expect(stored.installation_id).toBe(who.installationId);
    expect(stored.expires_at.getTime()).toBe(first.expiresAt.getTime());
    expect(Object.keys(stored).sort()).toEqual(['_id','account_id','expires_at','generation','installation_id','refresh_digest','state']);
    expect(JSON.stringify(stored).includes(first.refreshSecret)||JSON.stringify(stored).includes(next.refreshSecret)).toBe(false);
    expect((await family.rotate(first)).valid).toBe(false); // No sibling / no raw recovery after client loss.
    expect(await family.revoke({familyId:next.familyId,accountId:other.accountId,installationId:who.installationId})).toBe(false);
    expect(await family.revoke({familyId:next.familyId,...who})).toBe(true);
    expect((await family.rotate(next)).recovery).toBe('fresh-sign-in');
    expect((await collection.findOne({_id:first.familyId})).refresh_digest).toBeUndefined();
    const expires=await family.issue(who);
    now=expires.expiresAt.getTime();
    expect((await family.rotate(expires)).valid).toBe(false);
    expect(await db.listCollections({name:'refresh_tokens'}).toArray()).toEqual([]);
  }),20_000);

  it('fails closed on observed losses before and after the CAS, including failed compensation',async()=>withReplica(async db=>{
    const who=await seed(db);
    const stable=createPrivateRefreshFamilyExperiment({enabled:true,database:async()=>db});
    for (const scenario of ['before','after','after-no-compensation']) {
      const issued=await stable.issue(who);
      expect(issued.valid).toBe(true);
      const base=db.collection(PRIVATE_REFRESH_FAMILIES);
      const proxied={collection(name){
        if(name!==PRIVATE_REFRESH_FAMILIES) return db.collection(name);
        return {
          findOne: (...args)=>base.findOne(...args),
          async findOneAndUpdate(...args){
            if(scenario!=='before') await base.findOneAndUpdate(...args);
            throw new Error('fixture ambiguous commit response');
          },
          async updateOne(...args){
            if(scenario==='after-no-compensation') throw new Error('fixture storage unavailable during compensation');
            return base.updateOne(...args);
          },
        };
      }};
      const unreliable=createPrivateRefreshFamilyExperiment({enabled:true,database:async()=>proxied});
      expect((await unreliable.rotate(issued)).recovery).toBe('fresh-sign-in');
      expect((await stable.rotate(issued)).valid).toBe(false);
      const row=await base.findOne({_id:issued.familyId});
      expect(row.state).toBe(scenario==='after-no-compensation'?'active':'revoked');
      expect(row.generation).toBe(scenario==='before'?0:1);
    }
  }),20_000);

  it('denies publication when revoked or account replacement is detected after committing the CAS',async()=>withReplica(async db=>{
    for(const action of ['family-revoke','installation-revoke','replace-owner']){
      const who=await seed(db);
      const stable=createPrivateRefreshFamilyExperiment({enabled:true,database:async()=>db});
      const issued=await stable.issue(who);
      expect(issued.valid).toBe(true);
      const base=db.collection(PRIVATE_REFRESH_FAMILIES);
      const controlled={collection(name){
        if(name!==PRIVATE_REFRESH_FAMILIES) return db.collection(name);
        return {
          findOne:(...args)=>base.findOne(...args),
          updateOne:(...args)=>base.updateOne(...args),
          async findOneAndUpdate(...args){
            const committed=await base.findOneAndUpdate(...args);
            if(action==='family-revoke') await stable.revoke({familyId:issued.familyId,...who});
            if(action==='installation-revoke') await db.collection('installations').updateOne({installation_id:who.installationId},
              {$set:{state:'revoked',revoked_at:new Date()}});
            if(action==='replace-owner'){
              await db.collection('users').deleteOne({_id:who.accountId});
              await db.collection('users').insertOne({...who.account,_id:new ObjectId()});
            }
            return committed;
          }
        };
      }};
      const race=createPrivateRefreshFamilyExperiment({enabled:true,database:async()=>controlled});
      expect((await race.rotate(issued)).recovery).toBe('fresh-sign-in');
      const row=await base.findOne({_id:issued.familyId});
      expect(row.account_id.equals(who.accountId)).toBe(true);
      expect(row.state).toBe('revoked');
      expect((await stable.rotate(issued)).valid).toBe(false);
    }
  }),20_000);
});
