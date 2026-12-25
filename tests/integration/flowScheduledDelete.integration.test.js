import { describe,it,expect } from 'vitest';
import { MongoClient, ObjectId } from 'mongodb';
import { createFlowScheduledExecutor } from '../../src/services/flowScheduledExecution.js';
import { Queue,Worker } from 'bullmq';
import IORedis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { createFlowScheduledStore } from '../../src/db/flowScheduledTasks.js';
import { reconcileFlowTasks,processFlowTask } from '../../src/queue/flowScheduledWorker.js';
import Fastify from 'fastify';
import { flowScheduledTaskRoutes } from '../../src/routes/flowScheduledTasks.js';
const mongoUrl=process.env.FLOW_TASK_DELETE_TEST_MONGO;
const redisUrl=process.env.FLOW_TASK_DELETE_TEST_REDIS;
const loopback=(url,protocol)=>new RegExp('^'+protocol+':[/][/](127[.]0[.]0[.]1|localhost):[0-9]+/?$').test(url??'');
const owner={accountId:'a'.repeat(24),accountEmail:'owner@example.invalid',installationId:'test-device',product:'flow'};
const other={accountId:'b'.repeat(24),accountEmail:'other@example.invalid',installationId:'other-device',product:'flow'};
const instruction="Summarize today's India news every day at 08:00";
describe.skipIf(!mongoUrl||!redisUrl)('real MongoDB and Redis task deletion',()=>{
  it('fences stale BullMQ dispatch and concurrent CAS, preserves running result, cancels pending/device, isolates archive',async()=>{
    if(!loopback(mongoUrl,'mongodb')||!loopback(redisUrl,'redis'))throw Error('Use dedicated disposable loopback databases only.');
    const id=randomUUID();
    const client=new MongoClient(mongoUrl,{serverSelectionTimeoutMS:5000});
    const db=client.db('flow_task_delete_test_'+id.replaceAll('-',''));
    const qConn=new IORedis(redisUrl,{maxRetriesPerRequest:1});
    const wConn=new IORedis(redisUrl,{maxRetriesPerRequest:null});
    const queue=new Queue('flow-delete-test-'+id,{connection:qConn});
    let worker,app;
    try {
      const time={ms:Date.parse('2099-12-22T07:00:00Z')};
      const options={getDb:async()=>db,now:()=>new Date(time.ms),verifyGrant:async()=>true,guardTransition:async(t,next)=>(await db.collection('flow_scheduled_tasks').replaceOne({_id:t._id,accountId:t.accountId,rev:t.rev},next)).modifiedCount===1?next:null};
      const a=createFlowScheduledStore(options),b=createFlowScheduledStore(options);
      await a.ensureIndexes();
      const create=async(key,query=instruction)=>{const p=await a.preview(owner,{instruction:query,timezone:'UTC'});return a.confirmPreview(owner,{previewId:p.id,previewDigest:p.digest,confirmed:true,clientRequestId:key},{resolveDevice:async()=> 'test-device',reauthorize:async()=>owner});};
      const pending=await create('pending'),queued=await create('queued'),running=await create('running'),device=await create('device','Remind me to review notes on 2099-12-25 at 09:30');
      for(const [task,key] of [[pending,'pending-run'],[queued,'queue-run'],[running,'running-run']])await a.runNow(owner.accountId,task.id,key);
      const deviceRun=await a.runNow(owner.accountId,device.id,'device-run');
      const candidates=await a.reconcile(),byId=new Map(candidates.map(c=>[c.taskId,c]));
      expect(candidates).toHaveLength(3);
      const live=await a.lock(byId.get(running.id));
      expect(live).not.toBeNull();
      await queue.add('run',byId.get(queued.id),{jobId:'stale-queued'});
      await a.markQueued(byId.get(queued.id));
      await expect(b.deleteTask(other.accountId,queued.id)).rejects.toMatchObject({statusCode:404});
      const deletes=await Promise.all([a.deleteTask(owner.accountId,queued.id),b.deleteTask(owner.accountId,queued.id)]);
      expect(deletes[0]).toEqual(deletes[1]);
      for(const task of [pending,running,device])await b.deleteTask(owner.accountId,task.id);
      expect(await a.assertLease(live.task,live.run)).toBe(false);expect(await a.beginDispatch(live.task,live.run)).toBe(false);
      expect(await a.lock(byId.get(pending.id))).toBeNull();
      await a.heartbeat(owner,'test-device');
      expect(await a.claimDevice(owner,'test-device',device.id,deviceRun.id)).toBeNull();
      expect(await a.complete(live.task,live.run,{status:'failed',retryable:true,summary:'Verified result, no retry'})).toBe(false);
      let executed=0;
      const finished=new Promise((resolve,reject)=>{
        worker=new Worker(queue.name,job=>processFlowTask(job.data,{store:b,execute:async()=>{executed++;return {status:'succeeded',summary:'Must not execute'};}}),{connection:wConn,autorun:false});
        worker.once('completed',(_job,result)=>resolve(result));
        worker.once('error',reject);
      });
      void worker.run().catch(()=>{});
      const result=await Promise.race([finished,new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('Redis dispatch did not complete')),10000);t.unref();})]);
      expect(result).toBe(false);expect(executed).toBe(0);
      time.ms+=7*24*3600_000;
      expect(await reconcileFlowTasks({store:a,publish:c=>queue.add('run',c)})).toBe(0);
      expect(await a.list(owner.accountId)).toEqual([]);
      expect(await a.listDeleted(other.accountId)).toEqual([]);
      expect((await a.listDeleted(owner.accountId)).map(t=>t.id).sort()).toEqual([pending,queued,running,device].map(t=>t.id).sort());
      for(const task of [pending,queued,device]){
        expect(await a.history(owner.accountId,task.id)).toMatchObject([{status:'cancelled'}]);
        await expect(a.history(other.accountId,task.id)).rejects.toMatchObject({statusCode:404});
        await expect(a.runNow(owner.accountId,task.id,'new-run')).rejects.toMatchObject({code:'TASK_DELETED'});
        await expect(a.resume(owner.accountId,task.id)).rejects.toMatchObject({code:'TASK_DELETED'});
      }
      expect(await a.history(owner.accountId,running.id)).toMatchObject([{status:'cancelled',summary:'Schedule deleted before execution.'}]);
      app=Fastify();
      await app.register(flowScheduledTaskRoutes,{enabled:()=>true,store:b,ownerFor:async req=>req.headers['x-user']==='other'?other:owner});
      const base='/v1/flow/tasks';
      expect((await app.inject({url:base})).json().items).toEqual([]);
      expect((await app.inject({url:base+'?includeDeleted=1'})).json().deletedItems).toHaveLength(4);
      expect((await app.inject({url:base+'?includeDeleted=1',headers:{'x-user':'other'}})).json().deletedItems).toEqual([]);
      expect((await app.inject({url:base+'/'+queued.id+'/runs'})).json().items).toMatchObject([{status:'cancelled'}]);
      expect((await app.inject({method:'POST',url:base+'/'+queued.id+'/delete',payload:{confirmed:true},headers:{'x-user':'other'}})).statusCode).toBe(404);
      expect((await app.inject({method:'POST',url:base+'/'+queued.id+'/delete',payload:{confirmed:false}})).statusCode).toBe(400);
    } finally {
      await app?.close();
      await worker?.close();
      await queue.close();
      qConn.disconnect();wConn.disconnect();
      await client.close();
    }
  },30000);
});

describe.skipIf(!mongoUrl||!redisUrl)('real queued configurable read-only scheduled task',()=>{
  it('executes scoped Gmail and public topic reads once through MongoDB and BullMQ with restart, exact lease and account boundary', async()=>{
    if(!loopback(mongoUrl,'mongodb')||!loopback(redisUrl,'redis'))throw Error('Use dedicated disposable loopback databases only.');
    const id=randomUUID(),client=new MongoClient(mongoUrl,{serverSelectionTimeoutMS:5000});
    const db=client.db('flow_task_scoped_test_'+id.replaceAll('-',''));
    const qConn=new IORedis(redisUrl,{maxRetriesPerRequest:1}),wConn=new IORedis(redisUrl,{maxRetriesPerRequest:null});
    const queue=new Queue('flow-scoped-test-'+id,{connection:qConn});
    let worker;
    try {
      const member={accountId:String(new ObjectId()),accountEmail:'fixture-member@example.invalid',installationId:'fixture-member-install',product:'flow'}, scopedOwner='aimagic_'+member.accountId, connection='ca_scoped_test';
      const now=Date.parse('2099-12-22T07:00:00Z');
      await db.collection('composio_sessions').insertOne({_id:scopedOwner,sessionId:'scope-session'});
      const metadata={slug:'GMAIL_FETCH_EMAILS',toolkit:{slug:'gmail'},version:'20991222_01',tags:['readOnlyHint'],inputParameters:{type:'object',properties:{
        query:{type:'string'},max_results:{type:'integer',maximum:25},include_payload:{type:'boolean'},verbose:{type:'boolean'}
      },required:['query','max_results'],additionalProperties:false}};
      const session={sessionId:'scope-session',config:{user_id:scopedOwner,instant:false,multi_account:{enable:false}},toolkits:async()=>({items:[{slug:'gmail',isNoAuth:false,connection:{isActive:true,connectedAccount:{id:connection,status:'ACTIVE'}}}],cursor:null})};
      let reads=0,news=0;
      const sdk={use:async()=>session,connectedAccounts:{list:async()=>({items:[{id:connection,toolkit:{slug:'gmail'},status:'ACTIVE',isDisabled:false,userId:scopedOwner,experimental:{accountType:'PRIVATE'},updatedAt:'2099-12-22T06:00:00Z'}],nextCursor:null})},tools:{
        getRawComposioToolBySlug:async()=>metadata,
        execute:async(tool,input)=>{
          reads++;expect(tool).toBe('GMAIL_FETCH_EMAILS');
          expect(input).toMatchObject({userId:scopedOwner,connectedAccountId:connection,arguments:{query:'newer_than:1d subject:"QA Report"',max_results:25,include_payload:false,verbose:false}});
          return {successful:true,data:{messages:[{messageId:'qa1',subject:'QA Report complete',sender:'fixture@example.test',messageTimestamp:'2099-12-22T06:00:00Z'},{messageId:'bad',subject:'Other private item',sender:'fixture@example.test',messageTimestamp:'2099-12-22T06:00:00Z'}]}};
        }
      }};
      const feed='<rss><channel><item><title>Java release delivers language changes - Example Press</title><source>Example Press</source><link>https://news.google.com/rss/articles/'+'x'.repeat(30)+'</link><pubDate>Tue, 22 Dec 2099 06:00:00 GMT</pubDate></item></channel></rss>';
      const executor=createFlowScheduledExecutor({enabled:()=>true,getAccount:async()=>({_id:member.accountId,email:member.accountEmail,status:'active'}),getDatabase:async()=>db,getSdk:()=>sdk,now:()=>now,fetchImpl:async raw=>{news++;expect(new URL(raw).origin).toBe('https://news.google.com');return new Response(feed);}});
      const options={getDb:async()=>db,now:()=>new Date(now),verifyConnection:executor.resolveFlowScheduledGmailConnection,verifyGrant:async()=>true,guardTransition:async(t,next)=>(await db.collection('flow_scheduled_tasks').replaceOne({_id:t._id,accountId:t.accountId,rev:t.rev},next)).modifiedCount===1?next:null};
      const createStore=createFlowScheduledStore(options),workerStore=createFlowScheduledStore(options);
      await createStore.ensureIndexes();
      const create=async(key,instruction)=>{const p=await createStore.preview(member,{instruction,timezone:'UTC'});return createStore.confirmPreview(member,{previewId:p.id,previewDigest:p.digest,confirmed:true,clientRequestId:key},{reauthorize:async()=>member});};
      const gmail=await create('custom-gmail','Every day at 10 PM, check my Gmail for subject "QA Report"');
      const topical=await create('custom-news','Find public news about Java release every day at 8 PM');
      expect(reads).toBe(0);expect(news).toBe(0);
      for(const task of [gmail,topical]){
        const [a,b]=await Promise.all([createStore.runNow(member.accountId,task.id,'manual'),workerStore.runNow(member.accountId,task.id,'manual')]);
        expect(a.id).toBe(b.id);
      }
      const pending=await createStore.reconcile();
      expect(pending).toHaveLength(2);
      for(const candidate of pending){
        await queue.add('run',candidate,{jobId:candidate.runId});await createStore.markQueued(candidate);
      }
      // A fresh store/worker reads persisted operations; duplicate attempts
      // are fenced by the exact run+epoch, not UI or process memory.
      const complete=new Promise((resolve,reject)=>{
        let finished=0;
        worker=new Worker(queue.name,job=>processFlowTask(job.data,{store:workerStore,execute:executor.executeFlowScheduledRun}),{connection:wConn,autorun:false});
        worker.on('completed',()=>{if(++finished===2)resolve();});
        worker.once('error',reject);worker.once('failed',(_job,error)=>reject(error));
      });
      void worker.run().catch(()=>{});
      await Promise.race([complete,new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('Scoped work did not complete')),12_000);t.unref();})]);
      expect(reads).toBe(1);expect(news).toBe(3);
      const gmailRuns=await workerStore.history(member.accountId,gmail.id),newsRuns=await workerStore.history(member.accountId,topical.id);
      expect(gmailRuns[0]).toMatchObject({status:'succeeded',summary:expect.stringContaining('QA Report complete')});
      expect(gmailRuns[0].summary).not.toContain('Other private item');
      expect(newsRuns[0]).toMatchObject({status:'succeeded',summary:expect.stringContaining('Java release delivers language changes')});
      expect(await processFlowTask(pending[0],{store:createStore,execute:executor.executeFlowScheduledRun})).toBe(false);
      expect(await createStore.list(other.accountId)).toEqual([]);
      expect(reads).toBe(1);expect(news).toBe(3);
    }finally{
      await worker?.close();await queue.close();qConn.disconnect();wConn.disconnect();await db.dropDatabase();await client.close();
    }
  },30000);
});
