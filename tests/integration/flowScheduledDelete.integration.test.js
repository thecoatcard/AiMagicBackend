import { describe,it,expect } from 'vitest';
import { MongoClient } from 'mongodb';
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
const owner={accountId:'delete-test-owner',accountEmail:'owner@example.invalid'};
const other={accountId:'delete-test-other',accountEmail:'other@example.invalid'};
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
      const options={getDb:async()=>db,now:()=>new Date(time.ms)};
      const a=createFlowScheduledStore(options),b=createFlowScheduledStore(options);
      await a.ensureIndexes();
      const create=(key,query=instruction)=>a.create(owner,{instruction:query,timezone:'UTC',confirmed:true,clientRequestId:key},{resolveDevice:async()=> 'test-device'});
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
      expect(await a.assertLease(live.task,live.run)).toBe(true);
      expect(await a.lock(byId.get(pending.id))).toBeNull();
      await a.heartbeat(owner,'test-device');
      expect(await a.claimDevice(owner,'test-device',device.id,deviceRun.id)).toBeNull();
      expect(await a.complete(live.task,live.run,{status:'failed',retryable:true,summary:'Verified result, no retry'})).toBe(true);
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
      expect(await a.history(owner.accountId,running.id)).toMatchObject([{status:'failed',summary:'Verified result, no retry'}]);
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
