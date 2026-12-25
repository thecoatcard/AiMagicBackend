import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {MongoClient} from 'mongodb';
import {createFlowScheduledStore} from '../src/db/flowScheduledTasks.js';
// Explicit disposable loopback only. No production config or provider.
const uri=process.env.WAVE4_BENCH_MONGO;
assert.equal(uri,'mongodb://127.0.0.1:37151/?replicaSet=qa14&directConnection=true');
const quantiles=v=>{const a=v.slice().sort((x,y)=>x-y);return {n:a.length,p50:a[Math.ceil(.5*a.length)-1],p95:a[Math.ceil(.95*a.length)-1],p99:a[Math.ceil(.99*a.length)-1],max:a.at(-1)}};
const client=new MongoClient(uri,{maxPoolSize:20,monitorCommands:true,serverSelectionTimeoutMS:3000});
await client.connect();const hello=await client.db('admin').command({hello:1});assert.equal(hello.setName,'qa14');assert.equal(hello.isWritablePrimary,true);
const result=[];
try{
 for(const count of [100,1000]){
  const name='flow_wave4_bench_'+randomUUID().replaceAll('-',''),db=client.db(name);
  assert.match(name,/^flow_wave4_bench_[a-f0-9]{32}$/);
  try{
   const store=createFlowScheduledStore({getDb:async()=>db});await store.ensureIndexes();
   for(const phase of ['insert','steady-update']){
    const commands={update:0,find:0},fn=e=>{if(e.databaseName===name&&Object.hasOwn(commands,e.commandName))commands[e.commandName]++;};
    const latencies=[],queue=[],failures=[];let next=0,active=0,peak=0;const cpu=process.cpuUsage(),mem=process.memoryUsage(),began=performance.now();
    client.on('commandStarted',fn);
    try{await Promise.all(Array.from({length:20},async()=>{while(next<count){const i=next++;const started=performance.now();queue.push(started-began);active++;peak=Math.max(active,peak);try{const v=await store.heartbeat({accountId:'fixture-'+i},'installation-'+i);assert.ok(Array.isArray(v.pending)&&v.pending.length===0&&Number.isFinite(Date.parse(v.expiresAt)));}catch(e){failures.push(e.name);}finally{active--;latencies.push(performance.now()-started);}}}));}finally{client.off('commandStarted',fn);}
    result.push({count,phase,parallelism:20,peakActive:peak,completed:count-failures.length,failures:failures.length,commands,operationLatencyMs:quantiles(latencies),queuedStartMs:quantiles(queue),wallMs:performance.now()-began,cpuMicros:process.cpuUsage(cpu),heapDeltaBytes:process.memoryUsage().heapUsed-mem.heapUsed,rssDeltaBytes:process.memoryUsage().rss-mem.rss});
    assert.equal(failures.length,0);assert.equal(commands.update,count);assert.equal(commands.find,count);
   }
   assert.equal(await db.collection('flow_scheduled_devices').countDocuments(),count);
  }finally{if(db.databaseName===name&&/^flow_wave4_bench_[a-f0-9]{32}$/.test(name))await db.dropDatabase();}
 }
 console.log(JSON.stringify({schema:1,fixture:'real local Mongo replica, synthetic store heartbeat, bounded client pool20, no actual provider/account',results:result},null,2));
}finally{await client.close();}
