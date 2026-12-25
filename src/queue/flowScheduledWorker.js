import { Queue,Worker } from 'bullmq';
import IORedis from 'ioredis';
import { getActiveRedisUrl,redisEvents } from '../redis/client.js';
const NAME='aimagic-flow-scheduled-tasks';
const redis=worker=>new IORedis(getActiveRedisUrl(),{maxRetriesPerRequest:worker?null:1,enableOfflineQueue:worker,enableReadyCheck:false,...(!worker&&{commandTimeout:5_000})});
export async function reconcileFlowTasks({store,publish}){
  const candidates=await store.reconcile();
  for(const candidate of candidates){
    try{await publish(candidate);await store.markQueued(candidate);}catch{/* Mongo outbox remains durable; next sweep retries */}
  }
  return candidates.length;
}
export async function processFlowTask(candidate,{store,execute,signal}){
  if(signal?.aborted)return false;
  const locked=await store.lock(candidate);if(!locked)return false;
  const {task,run}=locked;
  const limited=AbortSignal.timeout(60_000), active=signal?AbortSignal.any([signal,limited]):limited;
  let outcome;
  try{
    outcome=await execute({task,run,signal:active,assertLease:()=>store.assertLease(task,run),beginDispatch:()=>store.beginDispatch(task,run)});
  }catch{outcome={status:'unknown',summary:'The scheduled read result could not be confirmed; it was not automatically retried.'};}
  return store.complete(task,run,outcome);
}
export function startFlowScheduledWorker({store,execute,log,intervalMs=15_000}){
  const quit=new AbortController();let q,w,connection,workerConnection,closed=false,poll=null,lifecycle=Promise.resolve();
  function start(){
    if(closed)return;
    connection=redis(false);workerConnection=redis(true);
    q=new Queue(NAME,{connection,defaultJobOptions:{attempts:1,removeOnComplete:true,removeOnFail:true}});
    w=new Worker(NAME,job=>processFlowTask(job.data,{store,execute,signal:quit.signal}),{connection:workerConnection,concurrency:2});
    q.on('error',()=>log?.warn?.('[Flow tasks] queue unavailable; outbox retained'));
    w.on('error',()=>log?.warn?.('[Flow tasks] worker unavailable; outbox retained'));
  }
  async function closeResources(){
    const old=[q,w,connection,workerConnection];q=w=connection=workerConnection=null;
    await Promise.allSettled([old[0]?.close(),old[1]?.close()]);
    for(const c of old.slice(2))c?.disconnect();
  }
  function failover(){
    if(closed)return;
    lifecycle=lifecycle.then(async()=>{await closeResources();start();}).catch(()=>log?.warn?.('[Flow tasks] queue reconnect failed'));
  }
  try{start();}catch{log?.warn?.('[Flow tasks] queue startup failed; outbox remains durable');}
  redisEvents.on('failover',failover);
  function tick(){
    if(closed||poll)return;
    if(!q||!w)failover();
    const queue=q;
    // Mongo scheduling/terminalization (including devices) must continue
    // even when the Redis client cannot be constructed or reconnected.
    poll=reconcileFlowTasks({store,publish:c=>{if(!queue)throw Error('Queue unavailable');return queue.add('run',c,{jobId:c.runId+'-'+c.epoch});}})
      .catch(()=>log?.warn?.('[Flow tasks] reconciliation will retry')).finally(()=>{poll=null;});
  }
  const timer=setInterval(tick,intervalMs);timer.unref?.();tick();
  return async()=>{closed=true;quit.abort();clearInterval(timer);redisEvents.off('failover',failover);await lifecycle;await poll;await closeResources();};
}
