import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createFlowScheduledStore } from '../src/db/flowScheduledTasks.js';
import { startFlowScheduledWorker } from '../src/queue/flowScheduledWorker.js';

// Opt-in local integration only. Never point this at a shared or production service.
assert.equal(process.env.FLOW_TASK_SMOKE, '1');
for (const [key, protocol] of [['MONGODB_URI','mongodb:'], ['REDIS_URL','redis:']]) {
  const u = new URL(process.env[key] || 'invalid:');
  assert.equal(u.protocol, protocol);
  assert.equal(u.hostname, '127.0.0.1');
  assert.ok(u.port && Number(u.port)>0 && !u.username && !u.password, key+' must use a disposable loopback service');
}
const client = new MongoClient(process.env.MONGODB_URI,{serverSelectionTimeoutMS:30000});
const dbName='flow_task_smoke_'+randomUUID().replaceAll('-','');
let stop;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const owner={accountId:'a'.repeat(24),accountEmail:'fixture@example.invalid',installationId:'device-a',product:'flow'};
const other={accountId:'b'.repeat(24),accountEmail:'other@example.invalid',installationId:'device-b',product:'flow'};
let clock=new Date('2026-12-22T10:00:00Z'),executions=0;
async function waitFor(fn,label) {
  const until=Date.now()+20000;
  do {const value=await fn();if(value)return value;await sleep(100);}while(Date.now()<until);
  throw Error('Timed out: '+label);
}
try {
  await client.connect();
  const db=client.db(dbName);
  const makeStore=()=>createFlowScheduledStore({getDb:async()=>db,now:()=>new Date(clock),verifyGrant:async()=>true,guardTransition:async(t,next)=>(await db.collection('flow_scheduled_tasks').replaceOne({_id:t._id,accountId:t.accountId,rev:t.rev},next)).modifiedCount===1?next:null,verifyConnection:async()=>({connectionId:'synthetic-private-connection',sessionId:'synthetic-session',connectionRevision:'2026-12-22T00:00:00Z',sessionPolicyFingerprint:'a'.repeat(64),toolVersion:'v1',schemaDigest:'b'.repeat(64)})});
  let store=makeStore(); await store.ensureIndexes();
  const p=await store.preview(owner,{instruction:'Check my job application emails every evening at 8 PM',timezone:'Asia/Kolkata'});
  const confirm={previewId:p.id,previewDigest:p.digest,confirmed:true,clientRequestId:'synthetic-create'};
  const task=await store.confirmPreview(owner,confirm,{reauthorize:async()=>owner});
  const repeated=await store.confirmPreview(owner,confirm,{reauthorize:async()=>owner});
  assert.equal(repeated.id,task.id);
  const executor=async ({task:t,run,assertLease,beginDispatch})=>{
    assert.equal(t.accountId,owner.accountId);assert.equal(t.connectionId,'synthetic-private-connection');
    assert.ok(await assertLease());assert.ok(await beginDispatch());executions++;
    return {status:'succeeded',summary:'Synthetic read only; no external provider called.'};
  };
  stop=startFlowScheduledWorker({store,execute:executor,intervalMs:150,log:console});
  const first=await store.runNow(owner.accountId,task.id,'synthetic-run');
  const duplicate=await store.runNow(owner.accountId,task.id,'synthetic-run');
  assert.equal(first.id,duplicate.id);
  try { await waitFor(async()=> (await store.history(owner.accountId,task.id)).find(x=>x.id===first.id&&x.status==='succeeded'),'first run'); } catch(e){console.error('TASK DEBUG',JSON.stringify(await store.history(owner.accountId,task.id))); console.error('RECONCILE DEBUG',JSON.stringify(await store.reconcile()));throw e;}
  assert.equal(executions,1);
  await stop();stop=null;
  // Mongo retains the task and outbox while there is no Redis worker.
  clock=new Date('2026-12-24T16:00:00Z');
  store=makeStore();const candidates=await store.reconcile();
  assert.equal(candidates.length,1); assert.equal(candidates[0].taskId,task.id);
  // Reconcile repeated attempts before the worker reconnects; same occurrence ID.
  const again=await store.reconcile();assert.deepEqual(again,candidates);
  stop=startFlowScheduledWorker({store,execute:executor,intervalMs:150,log:console});
  await waitFor(async()=> (await store.history(owner.accountId,task.id)).filter(x=>x.status==='succeeded').length===2,'recovered occurrence');
  await sleep(500);assert.equal(executions,2);
  const dp=await store.preview(owner,{instruction:'On my PC, open my project every evening at 8 PM',timezone:'Asia/Kolkata'});
  const device=await store.confirmPreview(owner,{previewId:dp.id,previewDigest:dp.digest,confirmed:true,clientRequestId:'synthetic-device'},{resolveDevice:async()=> 'device-a',reauthorize:async()=>owner});
  const pending=await store.runNow(owner.accountId,device.id,'synthetic-device-run');
  assert.equal(pending.status,'waiting_device');
  const wrong=await store.heartbeat(owner,'device-b');assert.equal(wrong.pending.some(x=>x.taskId===device.id),false);
  assert.equal(await store.claimDevice(owner,'device-b',device.id,pending.id),null);
  const right=await store.heartbeat(owner,'device-a');assert.ok(right.pending.some(x=>x.taskId===device.id));
  const claim=await store.claimDevice(owner,'device-a',device.id,pending.id);
  assert.ok(claim?.leaseToken);assert.equal(claim.run.id,pending.id);
  await store.finishDevice(owner,'device-a',{taskId:device.id,runId:pending.id,leaseToken:claim.leaseToken,status:'handed_off',summary:'Synthetic reminder review only; no desktop action executed.'});
  await waitFor(async()=> (await store.history(owner.accountId,device.id)).find(x=>x.id===pending.id&&x.status==='handed_off'),'device handoff');
  assert.deepEqual(await store.list(other.accountId),[]);
  console.log('PASS real local MongoDB + BullMQ/Redis: idempotency, restart/durable recovery, coalesced occurrence, device fencing, isolated account.');
} finally {
  if(stop)await stop();
  await client.close();
}
