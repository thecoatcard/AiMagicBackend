import {afterAll,beforeAll,describe,it,expect} from 'vitest';
import {MongoClient,ObjectId} from 'mongodb';
import {randomUUID} from 'node:crypto';
import {createFlowScheduledStore} from '../../src/db/flowScheduledTasks.js';
import {createScheduledGrantTransition} from '../../src/db/flowScheduledGrantTransition.js';
const uri=process.env.GATEWAY_TEST_ACTION_MONGO_URL??process.env.GATEWAY_TEST_MONGO_URL;
// Only the two documented local disposable replica URI forms are accepted.
const local=/^mongodb:\/\/127\.0\.0\.1:\d{1,5}(?:\/?|\/\?replicaSet=qa14&directConnection=true)$/.test(uri??'');
describe.skipIf(!local)('actual majority scheduler grant transaction on disposable replica',()=>{
 let mongo,db;const name='flow_wave3_grant_'+randomUUID().replaceAll('-','');
 beforeAll(async()=>{mongo=await MongoClient.connect(uri);db=mongo.db(name);const hello=await db.admin().command({hello:1});expect(typeof hello.setName).toBe('string');});
 afterAll(async()=>{if(db?.databaseName===name)await db.dropDatabase();await mongo?.close();});
 it('revocation before transaction and after dispatch claim blocks effect, and revoked completion never publishes private data',async()=>{
  const owner={accountId:String(new ObjectId()),accountEmail:'txn@fixture.invalid',installationId:'install-'+randomUUID(),product:'flow'};
  const users=db.collection('users'),inst=db.collection('installations'),tasks=db.collection('flow_scheduled_tasks');
  await users.insertOne({_id:new ObjectId(owner.accountId),email:owner.accountEmail,status:'active'});
  await inst.insertOne({installation_id:owner.installationId,account_id:owner.accountId,account_email:owner.accountEmail,product:'flow',state:'active',revoked_at:null});
  let time=Date.parse('2026-12-25T00:00:00Z'),when='none';
  const revoke=()=>inst.updateOne({installation_id:owner.installationId},{$set:{state:'revoked',revoked_at:new Date()}},{writeConcern:{w:'majority'}});
  const restore=()=>inst.updateOne({installation_id:owner.installationId},{$set:{state:'active',revoked_at:null}},{writeConcern:{w:'majority'}});
  const verifyGrant=async()=>!!await inst.findOne({installation_id:owner.installationId,state:'active',revoked_at:null},{readConcern:{level:'majority'}});
  const guarded=createScheduledGrantTransition({getDb:async()=>db});
  const guardTransition=async(t,next,clock)=>{if(when==='before')await revoke();const result=await guarded(t,next,clock);if(when==='after')await revoke();return result;};
  // Exercise the pre-correction store's unguarded task-CAS seam too: if it
  // tries to publish/claim directly, independently revoke before that write.
  const interceptDb={collection(name){const collection=db.collection(name);if(name!=='flow_scheduled_tasks')return collection;
    return new Proxy(collection,{get(target,key){if(key==='replaceOne')return async(filter,next,opts)=>{if(when==='before'&&(next.activeRun?.dispatchState==='started'||next.activeRun?.status==='succeeded'))await revoke();return target.replaceOne(filter,next,opts);};const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;}});}};
  const options={getDb:async()=>interceptDb,now:()=>new Date(time),verifyGrant,guardTransition},store=createFlowScheduledStore(options);await store.ensureIndexes();
  const p=await store.preview(owner,{instruction:'Find public news about Java release every day at 8 PM',timezone:'UTC'});
  const item=await store.confirmPreview(owner,{previewId:p.id,previewDigest:p.digest,clientRequestId:'txn-create',confirmed:true},{reauthorize:async()=>owner});
  const claim=async key=>{const run=await store.runNow(owner.accountId,item.id,key),c=(await store.reconcile()).find(c=>c.runId===run.id);return store.lock(c);};
  const a=await claim('before');when='before';expect(await store.beginDispatch(a.task,a.run)).toBe(false);expect((await tasks.findOne({_id:item.id})).activeRun.dispatchState).toBe('not_dispatched');
  await store.complete(a.task,a.run,{status:'failed',summary:'PRIVATE BEFORE'});await store.reconcile();expect((await store.history(owner.accountId,item.id))[0].summary).not.toContain('PRIVATE');
  await restore();when='none';const b=await claim('after');when='after';expect(await store.beginDispatch(b.task,b.run)).toBe(false);expect((await tasks.findOne({_id:item.id})).activeRun.dispatchState).toBe('started');
  await store.complete(b.task,b.run,{status:'failed',summary:'PRIVATE AFTER'});await store.reconcile();expect((await store.history(owner.accountId,item.id)).find(x=>x.id===b.run.id).summary).not.toContain('PRIVATE');
  await restore();when='none';const c=await claim('complete');expect(await store.beginDispatch(c.task,c.run)).toBe(true);when='before';await store.complete(c.task,c.run,{status:'succeeded',summary:'PRIVATE COMPLETION'});await store.reconcile();const receipt=(await store.history(owner.accountId,item.id)).find(x=>x.id===c.run.id);expect(receipt.status).toBe('unknown');expect(receipt.summary).not.toContain('PRIVATE');expect(JSON.stringify(await db.collection('flow_scheduled_runs').find({accountId:owner.accountId}).toArray())).not.toContain('PRIVATE');
  await restore();when='none';const d=await claim('positive');expect(await store.beginDispatch(d.task,d.run)).toBe(true);expect(await store.complete(d.task,d.run,{status:'succeeded',summary:'Confirmed synthetic result'})).toBe(true);expect((await store.history(owner.accountId,item.id)).find(x=>x.id===d.run.id).summary).toBe('Confirmed synthetic result');
 });
});
