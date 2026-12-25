import {afterAll,beforeAll,describe,it,expect} from 'vitest';
import {MongoClient,ObjectId} from 'mongodb';
import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {createFlowScheduledStore} from '../../src/db/flowScheduledTasks.js';
import {flowScheduledTaskRoutes,currentScheduledOwner} from '../../src/routes/flowScheduledTasks.js';
const uri=process.env.FLOW_TASK_DELETE_TEST_MONGO, local=/^mongodb:\/\/127\.0\.0\.1:\d+\/?$/.test(uri??'');
describe.skipIf(!local)('Wave3 durable exact schedule preview and dispatch with isolated Mongo',()=>{
 let mongo,db;const name='flow_wave3_schedule_'+randomUUID().replaceAll('-','');
 beforeAll(async()=>{mongo=await MongoClient.connect(uri);db=mongo.db(name);});afterAll(async()=>{if(db?.databaseName===name)await db.dropDatabase();await mongo?.close();});
 it('rejects legacy direct create, cross-owner/install, tamper, stale preview; idempotent same receipt creates exactly one',async()=>{
  const principal=(installationId)=>({accountId:String(new ObjectId()),accountEmail:'fixture@fixture.invalid',installationId,product:'flow'}),a=principal('install-a'),b=principal('install-b'),c={...a,installationId:'install-c'};
  let now=Date.parse('2026-12-25T00:00:00Z');const store=createFlowScheduledStore({getDb:async()=>db,now:()=>new Date(now)});await store.ensureIndexes();
  const identities={a,b,c};const app=Fastify();
  await app.register(flowScheduledTaskRoutes,{enabled:()=>true,store,ownerFor:async req=>identities[req.headers['x-fixture-owner']],deviceFor:async(req,o)=>o.installationId});
  const call=(owner,path,payload)=>app.inject({method:'POST',url:'/v1/flow/tasks'+path,headers:{'x-fixture-owner':owner},payload});
  const payload={instruction:'Remind me to review notes every weekday at 8 PM',timezone:'UTC'};
  try{
   const p=(await call('a','/preview',payload)).json().preview;expect(p.id).toBeTruthy();expect(p.digest).toMatch(/^[a-f0-9]{64}$/);
   const confirm={previewId:p.id,previewDigest:p.digest,confirmed:true,clientRequestId:'req-1'};
   const legacy=await call('a','',{...payload,confirmed:true,clientRequestId:'legacy'});expect(legacy.statusCode).toBe(409);expect(legacy.json().code).toBe('TASK_PREVIEW_UPGRADE_REQUIRED');
   expect(await db.collection('flow_scheduled_tasks').countDocuments({})).toBe(0);expect((await db.collection('flow_scheduled_previews').findOne({_id:p.id})).clientRequestId).toBeNull();
   for(const o of ['b','c'])expect((await call(o,'',confirm)).statusCode).toBe(409);
   expect((await call('a','',{...confirm,previewDigest:'a'.repeat(64)})).statusCode).toBe(409);
   const responses=await Promise.all([call('a','',confirm),call('a','',confirm)]);expect(responses.some(r=>r.statusCode===200)).toBe(true);
   const again=await call('a','',confirm);expect(again.statusCode).toBe(200);expect(await db.collection('flow_scheduled_tasks').countDocuments({})).toBe(1);
   expect((await call('a','',{...confirm,clientRequestId:'req-2'})).statusCode).toBe(409);
   const stale=(await call('a','/preview',payload)).json().preview;now+=6*60_000;
   expect((await call('a','',{...confirm,previewId:stale.id,previewDigest:stale.digest,clientRequestId:'stale'})).statusCode).toBe(409);
   expect(await db.collection('flow_scheduled_tasks').countDocuments({})).toBe(1);
  }finally{await app.close();}
 });
 it('uses durable dispatch CAS, rejects duplicate start and expired unknown replay across fresh stores',async()=>{
  let time=Date.parse('2026-12-25T00:00:00Z');const owner={accountId:String(new ObjectId()),accountEmail:'runner@fixture.invalid',installationId:'install-run',product:'flow'};
  const options={getDb:async()=>db,now:()=>new Date(time),verifyGrant:async()=>true,guardTransition:async(t,next)=>(await db.collection('flow_scheduled_tasks').replaceOne({_id:t._id,accountId:t.accountId,rev:t.rev},next)).modifiedCount===1?next:null},a=createFlowScheduledStore(options),b=createFlowScheduledStore(options);
  const p=await a.preview(owner,{instruction:'Find public news about Java release every day at 8 PM',timezone:'UTC'});
  const task=await a.confirmPreview(owner,{previewId:p.id,previewDigest:p.digest,confirmed:true,clientRequestId:'runner-1'},{reauthorize:async()=>owner});
  const r=await a.runNow(owner.accountId,task.id,'first'),candidate=(await a.reconcile()).find(c=>c.runId===r.id),locked=await a.lock(candidate);
  const attempts=await Promise.all([a.beginDispatch(locked.task,locked.run),b.beginDispatch(locked.task,locked.run)]);expect(attempts.filter(Boolean)).toHaveLength(1);
  time+=91000;expect((await b.reconcile()).some(c=>c.runId===r.id)).toBe(false);
  expect((await b.history(owner.accountId,task.id)).find(x=>x.id===r.id).status).toBe('unknown');
  expect(await b.complete(locked.task,locked.run,{status:'succeeded',summary:'stale result'})).toBe(false);
  const r2=await b.runNow(owner.accountId,task.id,'second'),c2=(await b.reconcile()).find(c=>c.runId===r2.id),lock2=await b.lock(c2);
  await a.pause(owner.accountId,task.id);expect(await b.beginDispatch(lock2.task,lock2.run)).toBe(false);expect(await b.complete(lock2.task,lock2.run,{status:'succeeded',summary:'stale result'})).toBe(false);
  expect((await b.history(owner.accountId,task.id)).find(x=>x.id===r2.id).status).toBe('cancelled');
 });
});
