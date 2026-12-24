import { describe,it,expect,vi } from 'vitest';
import Fastify from 'fastify';
import { previewSchedule,nextOccurrence } from '../../src/services/flowSchedule.js';
import { createFlowScheduledStore } from '../../src/db/flowScheduledTasks.js';
import { flowScheduledTaskRoutes,currentScheduledOwner,currentScheduledDevice } from '../../src/routes/flowScheduledTasks.js';
import { reconcileFlowTasks,processFlowTask } from '../../src/queue/flowScheduledWorker.js';
const clone=structuredClone;
const at=(obj,key)=>key.split('.').reduce((v,k)=>v?.[k],obj);
function matches(r,q){
  return Object.entries(q).every(([k,v])=>{
    if(k==='$or')return v.some(x=>matches(r,x));
    const actual=at(r,k);
    if(v&&typeof v==='object'&&!(v instanceof Date))return Object.entries(v).every(([op,val])=>{
      if(op==='$in')return val.includes(actual);
      if(op==='$ne')return actual!==val;
      if(op==='$lte')return actual!=null&&actual<=val;
      if(op==='$gt')return actual!=null&&actual>val;
      throw Error(op);
    });
    return v==null?actual==null:actual===v;
  });
}
function memory(){
  const collections=new Map();
  return {collection(name){
    if(collections.has(name))return collections.get(name);
    const docs=new Map();
    const api={
      docs,createIndex:vi.fn(async()=>{}),
      findOne:async q=>clone([...docs.values()].find(r=>matches(r,q))??null),
      countDocuments:async q=>[...docs.values()].filter(r=>matches(r,q)).length,
      find(q){let rows=[...docs.values()].filter(r=>matches(r,q));const c={
        sort(s){const [k,d]=Object.entries(s)[0];rows.sort((a,b)=>d*(+at(a,k)-+at(b,k)));return c;},
        limit(n){rows=rows.slice(0,n);return c;},toArray:async()=>clone(rows)};return c;},
      async insertOne(r){if(docs.has(r._id)||[...docs.values()].some(x=>x.accountId===r.accountId&&x.clientRequestId===r.clientRequestId))throw Object.assign(Error(),{code:11000});docs.set(r._id,clone(r));return{};},
      async replaceOne(q,r){const old=[...docs.values()].find(x=>matches(x,q));if(!old)return {modifiedCount:0};docs.set(old._id,clone(r));return {modifiedCount:1};},
      async updateOne(q,update,{upsert}={}){
        const old=[...docs.values()].find(x=>matches(x,q));
        if(old){docs.set(old._id,{...old,...clone(update.$set??{})});return {matchedCount:1};}
        if(upsert){docs.set(q._id,{_id:q._id,...clone(update.$setOnInsert??{}),...clone(update.$set??{})});return {matchedCount:0,upsertedCount:1};}
        return {matchedCount:0};
      }
    };collections.set(name,api);return api;
  }};
}
const owner={accountId:'account-a',accountEmail:'a@example.invalid'},other={accountId:'account-b',accountEmail:'b@example.invalid'};
const instruction='Check my job application emails every evening at 8 PM';
function fixture(){
  const db=memory();let time=Date.parse('2026-12-22T13:00:00Z');
  const clock={get:()=>new Date(time),advance:ms=>time+=ms};
  const verify=vi.fn(async()=>({connectionId:'owned-private'}));
  const options={getDb:async()=>db,now:clock.get,verifyConnection:verify};
  const store=createFlowScheduledStore(options);
  const create=(o=owner,i=instruction,clientRequestId='test-1',installation='device-a')=>store.create(o,{instruction:i,timezone:'Asia/Kolkata',confirmed:true,clientRequestId},{resolveDevice:async()=>installation});
  return {store,second:createFlowScheduledStore(options),db,clock,verify,create};
}
describe('schedule parser',()=>{
  it('parses daily and weekly with real timezone and rejects unsafe or ambiguous requests',()=>{
    const t=new Date('2026-12-22T13:00Z');
    expect(previewSchedule(instruction,'Asia/Kolkata',t)).toMatchObject({timezone:'Asia/Kolkata',schedule:{kind:'daily',time:'20:00'},nextRunAt:'2026-12-22T14:30:00.000Z'});
    expect(previewSchedule('Check my job application emails every Monday at 8 PM','Asia/Kolkata',t).schedule).toEqual({kind:'weekly',dayOfWeek:1,time:'20:00'});
    expect(previewSchedule('Remind me to review notes on 2026-12-25 at 09:30','UTC',t).scope.kind).toBe('device');
    expect(previewSchedule('On my PC, open my project every evening at 8 PM','UTC',t).scope).toEqual({kind:'device',app:'device',operation:'review_handoff',resource:'open my project'});
    expect(previewSchedule("Summarize today's India news every day at 08:00",'UTC',t).scope).toEqual({kind:'cloud_read',app:'web',operation:'india_daily_news',region:'IN',period:'today',limit:6});
    expect(()=>previewSchedule('Find news about any stocks every day at 08:00','UTC',t)).toThrow();
    expect(()=>previewSchedule('On my PC, delete files every evening at 8 PM','UTC',t)).toThrow();
    for(const text of ['Send an email every evening at 8 PM','Check my job application emails every evening at 8','Check my job application emails at 8 PM','Check my job application emails every evening at 8 AM','Check my job application emails every night at 8 AM','Remind me to read on 2026-02-31 at 09:30'])expect(()=>previewSchedule(text,'UTC',t)).toThrow();
  });
  it('recognizes the same supported action and exact daily clock in any order',()=>{
    const t=new Date('2026-12-22T13:00Z');
    const variants=[
      'Check my job application emails every day at 8 PM',
      'Check my job application emails at 8 PM every day',
      'Every day at 8 PM, check my job application emails.',
      'At 8 PM every day, check my job application emails',
      'Every day, check my job application emails at 8 PM.',
      '8 PM, check my job application emails every day',
      'Every day 20:00, check Gmail for job application emails.',
    ];
    const expected=previewSchedule(variants[0],'Asia/Kolkata',t);
    for(const text of variants){
      const preview=previewSchedule(text,'Asia/Kolkata',t);
      expect(preview).toEqual({...expected,instruction:text});
    }
    for(const text of ['9 AM every day, check my job application emails.','At 09:00, check job application replies daily','Check job application email updates daily at 9 AM']){
      expect(previewSchedule(text,'Asia/Kolkata',t)).toMatchObject({scope:expected.scope,schedule:{kind:'daily',time:'09:00'},nextRunAt:'2026-12-23T03:30:00.000Z'});
    }
    expect(previewSchedule('Every Monday at 8 PM, check my job application emails','Asia/Kolkata',t).schedule).toEqual({kind:'weekly',dayOfWeek:1,time:'20:00'});
    expect(previewSchedule('At 12 AM, remind me to review notes on 2026-12-25','UTC',t).schedule).toEqual({kind:'once',localDate:'2026-12-25',time:'00:00'});
    expect(previewSchedule('On 2026-12-25, remind me to review notes at 12 PM','UTC',t).schedule).toEqual({kind:'once',localDate:'2026-12-25',time:'12:00'});
    expect(previewSchedule('Every morning at 08:00, summarize today\'s India news','UTC',t).scope.app).toBe('web');
    expect(previewSchedule('Every evening at 8 PM, on my PC open my project','UTC',t).scope.operation).toBe('review_handoff');
  });
  it('rejects ambiguous or invalid times and does not broaden supported intent',()=>{
    const t=new Date('2026-12-22T13:00Z');
    const variants=[
      'Every day at 8, check my job application emails',
      'Every day at 13 PM, check my job application emails',
      'Every day at 8:60 PM, check my job application emails',
      'Every day at 25:00, check my job application emails',
      'Every evening at 9 AM, check my job application emails',
      'At 9 AM, check my job application emails',
      'Every day, check my job application emails',
      'Every day at 8 PM, check my job application emails at 9 PM',
      'Every day at 8 PM, remind me to review notes every Monday',
      'Remind me to review notes at 8 PM every day at 9 PM',
      'Every day at 8 PM, send a Gmail reply',
      'Every day at 8 PM, check Gmail for QA-subject',
      'Every evening at 8 PM, on my PC delete files',
      'On 2026-02-31 at 09:00, remind me to review notes',
    ];
    for(const text of variants)expect(()=>previewSchedule(text,'UTC',t),text).toThrow();
  });
  it('resolves half-hour gaps and repeated times, and non-hour offsets',()=>{
    const time=new Date('2026-01-01T00:00:00Z');
    for(const [date,clock,zone,utc] of [
      ['2026-10-04','02:15','Australia/Lord_Howe','2026-10-03T15:30:00.000Z'],
      ['2026-04-05','01:45','Australia/Lord_Howe','2026-04-04T14:45:00.000Z'],
      ['2026-12-31','09:00','Pacific/Chatham','2026-12-30T19:15:00.000Z'],
      ['2026-12-31','09:00','Asia/Kathmandu','2026-12-31T03:15:00.000Z']
    ]) expect(previewSchedule('Remind me to review notes on '+date+' at '+clock,zone,time).nextRunAt).toBe(utc);
  });
  it('spring gap moves to first valid time; fall fold executes earliest once',()=>{
    const s={kind:'daily',time:'02:30'};
    expect(nextOccurrence(s,'America/New_York',new Date('2026-03-08T00:00Z')).toISOString()).toBe('2026-03-08T07:00:00.000Z');
    const fall={kind:'daily',time:'01:30'};
    expect(nextOccurrence(fall,'America/New_York',new Date('2026-11-01T00:00Z')).toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(nextOccurrence(fall,'America/New_York',new Date('2026-11-01T05:30Z')).toISOString()).toBe('2026-11-02T06:30:00.000Z');
  });
});
describe('durable scheduler',()=>{
  it('pins own connection on create, repeat idempotency, strict account ownership',async()=>{
    const h=fixture(),t=await h.create();
    expect(t.connectionId).toBeUndefined();expect(h.verify).toHaveBeenCalledTimes(1);
    expect(await h.create()).toEqual(t);expect(h.verify).toHaveBeenCalledTimes(1);
    await expect(h.create(owner,'Remind me to read every day at 20:00')).rejects.toMatchObject({statusCode:409});
    expect(await h.store.list(other.accountId)).toEqual([]);
    await expect(h.store.history(other.accountId,t.id)).rejects.toMatchObject({statusCode:404});
    await expect(h.store.pause(other.accountId,t.id)).rejects.toMatchObject({statusCode:404});
    expect(h.db.collection('flow_scheduled_tasks').docs.get(t.id).connectionId).toBe('owned-private');
  });
  it('rejects a stale displayed occurrence, while exact idempotent replay works after it passes',async()=>{
    const h=fixture(),instruction='Check my job application emails every evening at 8 PM';
    const expectedNextRunAt=previewSchedule(instruction,'Asia/Kolkata',h.clock.get()).nextRunAt;
    const input={instruction,timezone:'Asia/Kolkata',confirmed:true,clientRequestId:'preview-confirm',expectedNextRunAt};
    const t=await h.store.create(owner,input);
    expect(t.nextRunAt).toBe(expectedNextRunAt);
    h.clock.advance(24*60*60_000);
    expect((await h.store.create(owner,input)).id).toBe(t.id);
    await expect(h.store.create(owner,{...input,clientRequestId:'new-stale'})).rejects.toMatchObject({code:'TASK_PREVIEW_CHANGED'});
    expect((await h.store.list(owner.accountId))).toHaveLength(1);
    await expect(h.store.create(owner,{...input,clientRequestId:'wrong-date',expectedNextRunAt:'2026-12-31T14:30:00.000Z'})).rejects.toMatchObject({code:'TASK_PREVIEW_CHANGED'});
    expect(h.verify).toHaveBeenCalledTimes(1);
  });
  it('rejects tomorrow preview that crosses local midnight before confirmation',async()=>{
    const h=fixture(),instruction='Remind me to review notes tomorrow at 9 AM';
    const expectedNextRunAt=previewSchedule(instruction,'Asia/Kolkata',h.clock.get()).nextRunAt;
    h.clock.advance(6*3600_000);
    await expect(h.store.create(owner,{instruction,timezone:'Asia/Kolkata',confirmed:true,clientRequestId:'relative',expectedNextRunAt},{resolveDevice:async()=> 'device-a'})).rejects.toMatchObject({code:'TASK_PREVIEW_CHANGED'});
    expect(await h.store.list(owner.accountId)).toEqual([]);
  });
  it('pauses a corrupted saved recurrence without starving other due work',async()=>{
    const h=fixture(),bad=await h.create(owner,instruction,'bad-schedule'),good=await h.create(owner,instruction,'good-schedule');
    h.db.collection('flow_scheduled_tasks').docs.get(bad.id).timezone='Invalid/Zone';
    h.clock.advance(90*60_000);
    const queued=await h.store.reconcile();
    expect(queued).toHaveLength(1);
    expect(queued[0].taskId).toBe(good.id);
    expect((await h.store.list(owner.accountId)).find(t=>t.id===bad.id).status).toBe('paused');
    expect((await h.store.history(owner.accountId,bad.id))[0]).toMatchObject({status:'failed',unread:true});
    const locked=await h.store.lock(queued[0]);
    expect(locked).not.toBeNull();
  });
  it('missing saved scope is paused and readable in task history instead of crashing the dashboard',async()=>{
    const h=fixture(),t=await h.create();
    h.db.collection('flow_scheduled_tasks').docs.get(t.id).scope=null;
    h.clock.advance(90*60_000);
    expect(await h.store.reconcile()).toEqual([]);
    expect((await h.store.list(owner.accountId))[0]).toMatchObject({id:t.id,status:'paused',scope:null});
    expect((await h.store.history(owner.accountId,t.id))[0].status).toBe('failed');
  });
  it('public India news is a bounded cloud read without a private connection',async()=>{
     const h=fixture(),t=await h.create(owner,"Summarize today's India news every evening at 8 PM");
     expect(h.verify).not.toHaveBeenCalled();
     await h.store.runNow(owner.accountId,t.id,'news-click');
     const candidate=(await h.store.reconcile())[0];
     const seen=vi.fn(async({task,assertLease})=>{expect(task.scope.app).toBe('web');expect(await assertLease()).toBe(true);return {status:'succeeded',summary:'Fixture news'};});
     expect(await processFlowTask(candidate,{store:h.store,execute:seen})).toBe(true);
     expect(seen).toHaveBeenCalledOnce();
  });
  it('two schedulers, lost Redis publication, lease expiry and stale completion are fenced',async()=>{
    const h=fixture(),t=await h.create();h.clock.advance(90*60_000);
    const candidateSets=await Promise.all([h.store.reconcile(),h.second.reconcile()]);
    expect(candidateSets.flat()).toHaveLength(1);
    const c=candidateSets.flat()[0];expect(c.runId).toHaveLength(64);
    await reconcileFlowTasks({store:h.store,publish:async()=>{throw Error('Redis unavailable');}});
    expect((await h.store.reconcile())[0]).toEqual(c);
    await reconcileFlowTasks({store:h.store,publish:async()=>{}});
    const locks=await Promise.all([h.store.lock(c),h.second.lock(c)]),first=locks.find(Boolean);
    expect(locks.filter(Boolean)).toHaveLength(1);
    h.clock.advance(91_000);
    const retry=(await h.store.reconcile())[0];expect(retry.runId).toBe(c.runId);expect(retry.epoch).toBeGreaterThan(c.epoch);
    expect(await h.store.complete(first.task,first.run,{status:'succeeded',summary:'Stale'})).toBe(false);
    expect(await h.store.lock(c)).toBeNull();
    const locked=await h.store.lock(retry);
    expect(await h.store.complete(locked.task,locked.run,{status:'succeeded',summary:'Confirmed fixture'})).toBe(true);
    await h.store.reconcile();
    const history=await h.store.history(owner.accountId,t.id);expect(history).toHaveLength(1);expect(history[0]).toMatchObject({status:'succeeded',unread:true});
    expect((await h.store.list(owner.accountId))[0].unreadCount).toBe(1);
    await h.store.markRead(owner.accountId,t.id,history[0].id);
    expect((await h.store.list(owner.accountId))[0].unreadCount).toBe(0);
  });
  it('claims the same run when queue publication wins the first revision CAS',async()=>{
    const h=fixture(),t=await h.create();
    await h.store.runNow(owner.accountId,t.id,'race');
    const candidate=(await h.store.reconcile())[0];
    const collection=h.db.collection('flow_scheduled_tasks');
    const original=collection.replaceOne.bind(collection);
    let raced=false;
    collection.replaceOne=async(q,r)=>{
      if(!raced&&r.activeRun?.status==='running'){
        raced=true;
        await h.second.markQueued(candidate);
      }
      return original(q,r);
    };
    const result=await h.store.lock(candidate);
    expect(raced).toBe(true);
    expect(result.run.status).toBe('running');
    expect(await h.second.lock(candidate)).toBeNull();
  });
  it('manual idempotency, overlap guard, pause/resume and capped safe retries',async()=>{
    const h=fixture(),t=await h.create();
    const r=await h.store.runNow(owner.accountId,t.id,'click-1');
    expect(await h.second.runNow(owner.accountId,t.id,'click-1')).toEqual(r);
    await expect(h.store.runNow(owner.accountId,t.id,'click-2')).rejects.toMatchObject({code:'TASK_IN_PROGRESS'});
    const candidate=(await h.store.reconcile())[0];
    const exec=vi.fn(async()=>({status:'failed',summary:'Transient read failure',retryable:true}));
    await processFlowTask(candidate,{store:h.store,execute:exec});expect(exec).toHaveBeenCalledTimes(1);
    expect(await h.store.reconcile()).toEqual([]);h.clock.advance(30_000);
    await processFlowTask((await h.store.reconcile())[0],{store:h.store,execute:exec});expect(exec).toHaveBeenCalledTimes(2);
    await h.store.reconcile();
    expect((await h.store.history(owner.accountId,t.id))[0].status).toBe('failed');
    expect((await h.store.runNow(owner.accountId,t.id,'click-1')).id).toBe(r.id);
    expect((await h.store.pause(owner.accountId,t.id)).status).toBe('paused');
    h.clock.advance(24*3600_000);expect(await h.store.reconcile()).toEqual([]);
    expect((await h.store.resume(owner.accountId,t.id)).status).toBe('active');
  });
  it('handoff acknowledgment is not successful execution',async()=>{
    const h=fixture(),t=await h.create(owner,'On my computer, open project every evening at 8 PM');
    const r=await h.store.runNow(owner.accountId,t.id,'handoff');
    await h.store.heartbeat(owner,'device-a');
    const c=await h.store.claimDevice(owner,'device-a',t.id,r.id);
    const outcome={taskId:t.id,runId:r.id,leaseToken:c.leaseToken,status:'succeeded',summary:'Reviewed'};
    await expect(h.store.finishDevice(owner,'device-a',outcome)).rejects.toMatchObject({statusCode:400});
    await h.store.finishDevice(owner,'device-a',{...outcome,status:'handed_off'});
    expect((await h.store.history(owner.accountId,t.id))[0].status).toBe('handed_off');
  });
  it('device offline, exact owner+installation claims, stale lease never replayed',async()=>{
    const h=fixture(),t=await h.create(owner,'Remind me to review notes every evening at 8 PM');
    expect(t.deviceBound).toBe(true);expect(t.deviceAssignment).toBe('creator');expect(t.deviceInstallationId).toBeUndefined();
    expect(h.db.collection('flow_scheduled_tasks').docs.get(t.id).deviceInstallationId).toBe('device-a');
    await expect(h.create(owner,'Remind me to review notes every evening at 8 PM','test-1','device-b')).rejects.toMatchObject({code:'DEVICE_BINDING_MISMATCH'});
    const r=await h.store.runNow(owner.accountId,t.id,'reminder');
    await expect(h.store.claimDevice(owner,'device-a',t.id,r.id)).rejects.toMatchObject({code:'DEVICE_OFFLINE'});
    const hb=await h.store.heartbeat(owner,'device-a');expect(hb.pending).toEqual([{taskId:t.id,runId:r.id}]);
    expect((await h.store.heartbeat(other,'device-b')).pending).toEqual([]);
    expect((await h.store.heartbeat(owner,'device-b')).pending).toEqual([]);
    expect(await h.store.claimDevice(owner,'device-b',t.id,r.id)).toBeNull();
    expect((await h.store.history(owner.accountId,t.id))[0].id).toBe(r.id);
    await expect(h.store.claimDevice(other,'device-b',t.id,r.id)).rejects.toMatchObject({statusCode:404});
    const claim=await h.store.claimDevice(owner,'device-a',t.id,r.id);expect(claim.run.status).toBe('running');
    const outcome={taskId:t.id,runId:r.id,leaseToken:claim.leaseToken,status:'succeeded',summary:'Reviewed'};
    await h.store.heartbeat(owner,'device-b');expect(await h.store.claimDevice(owner,'device-b',t.id,r.id)).toBeNull();
    await expect(h.store.finishDevice(owner,'device-b',outcome)).rejects.toMatchObject({code:'STALE_DEVICE_LEASE'});
    h.clock.advance(121_000);
    await expect(h.store.finishDevice(owner,'device-a',outcome)).rejects.toMatchObject({code:'STALE_DEVICE_LEASE'});
    await h.store.reconcile();expect((await h.store.history(owner.accountId,t.id))[0].status).toBe('unknown');
  });
});
describe('route entry point',()=>{
  it('support/impersonation and revoked or stale installation bindings are refused before device access',async()=>{
    const user={email:'a@example.invalid',product:'flow',sessionVersion:'v2',installationId:'device-a'};
    const request={user,headers:{authorization:'Bearer synthetic'},query:{}};
    const db={collection:()=>({findOne:async()=>({_id:'account-a',email:user.email,status:'active'})})};
    const getDatabase=vi.fn(async()=>db);
    const getInstallation=vi.fn(async id=>id==='device-a'?{installation_id:id,account_id:'account-a',account_email:user.email,product:'flow'}:null);
    const deps={getDatabase,getInstallation};
    for(const changes of [{supportSession:true},{impersonated:true},{installationId:undefined},{installationId:'revoked'}]){
      await expect(currentScheduledOwner({...request,user:{...user,...changes}},deps)).rejects.toMatchObject({statusCode:401});
    }
    expect(await currentScheduledOwner(request,deps)).toEqual(owner);
    await expect(currentScheduledOwner(request,{...deps,getInstallation:async()=>({installation_id:'device-a',account_id:'retired-account',account_email:user.email,product:'flow'})})).rejects.toMatchObject({statusCode:401});
    await expect(currentScheduledOwner(request,{...deps,getInstallation:async()=>({installation_id:'device-b',account_id:'account-a',account_email:user.email,product:'flow'})})).rejects.toMatchObject({statusCode:401});
    expect(await currentScheduledDevice(request,owner,deps)).toBe('device-a');
    await expect(currentScheduledDevice({...request,user:{email:user.email}},owner,deps)).rejects.toMatchObject({statusCode:401});
    await expect(currentScheduledDevice({...request,user:{...user,supportSession:true}},owner,deps)).rejects.toMatchObject({statusCode:401});
  });
  it('device task creation needs a server-resolved installation, rejects client binding and legacy create',async()=>{
    const h=fixture(),app=Fastify();
    const deviceFor=vi.fn(async req=>{if(req.headers['x-test-device']!=='active')throw Object.assign(Error('Verified Flow installation required'),{statusCode:401});return 'device-a';});
    await app.register(flowScheduledTaskRoutes,{enabled:()=>true,store:h.store,ownerFor:async()=>owner,deviceFor});
    const url='/v1/flow/tasks',payload={instruction:'Remind me to review notes every evening at 8 PM',timezone:'UTC',confirmed:true,clientRequestId:'device-r1'};
    expect((await app.inject({method:'POST',url,payload})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url,payload:{...payload,deviceInstallationId:'device-b'},headers:{'x-test-device':'active'}})).statusCode).toBe(400);
    const response=await app.inject({method:'POST',url,payload,headers:{'x-test-device':'active'}});
    expect(response.statusCode).toBe(200);
    expect(response.json().item).toMatchObject({deviceBound:true,deviceAssignment:'creator'});
    expect(JSON.stringify(response.json())).not.toContain('device-a');
    expect(h.db.collection('flow_scheduled_tasks').docs.get(response.json().item.id).deviceInstallationId).toBe('device-a');
    await app.close();
  });
  it('actual preview preserves a reordered instruction, changes no tasks, and create requires the exact confirmed preview',async()=>{
    const h=fixture(),app=Fastify();
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(h.clock.get());
    try{
      await app.register(flowScheduledTaskRoutes,{enabled:()=>true,store:h.store,ownerFor:async()=>owner});
      const base='/v1/flow/tasks';
      const instruction='Every day at 8 PM, check my job application emails.';
      const payload={instruction,timezone:'Asia/Kolkata'};
      const p=await app.inject({method:'POST',url:base+'/preview',payload});
      expect(p.statusCode).toBe(200);
      const {preview}=p.json();
      expect(preview).toMatchObject({instruction,schedule:{kind:'daily',time:'20:00'},timezone:'Asia/Kolkata',scope:{kind:'cloud_read',app:'gmail',operation:'check_job_application_emails'},nextRunAt:'2026-12-22T14:30:00.000Z'});
      expect(await h.store.list(owner.accountId)).toEqual([]);expect(h.verify).not.toHaveBeenCalled();
      const invalidPreview=await app.inject({method:'POST',url:base+'/preview',payload:{...payload,instruction:'Every day at 8 PM, check Gmail for QA-subject'}});
      expect(invalidPreview.statusCode).toBe(400);expect(invalidPreview.json().error).toMatch(/Supported tasks/);
      const unconfirmed=await app.inject({method:'POST',url:base,payload:{...payload,confirmed:false,clientRequestId:'prefix-preview',expectedNextRunAt:preview.nextRunAt}});
      expect(unconfirmed.statusCode).toBe(400);expect(h.verify).not.toHaveBeenCalled();
      const created=await app.inject({method:'POST',url:base,payload:{...payload,confirmed:true,clientRequestId:'prefix-preview',expectedNextRunAt:preview.nextRunAt}});
      expect(created.statusCode).toBe(200);expect(created.json().item).toMatchObject({instruction,schedule:preview.schedule,nextRunAt:preview.nextRunAt,scope:preview.scope});
      expect(h.verify).toHaveBeenCalledTimes(1);
    }finally{await app.close();vi.useRealTimers();}
  });
  it('disabled returns 404, body identity injection rejected, create and account boundary via actual Fastify',async()=>{
    const h=fixture(),app=Fastify();let enabled=false;
    await app.register(flowScheduledTaskRoutes,{enabled:()=>enabled,store:h.store,ownerFor:async req=>req.headers['x-user']==='other'?other:owner,deviceFor:async()=> 'device-a'});
    const base='/v1/flow/tasks';
    expect((await app.inject({method:'GET',url:base})).statusCode).toBe(404);enabled=true;
    const p=await app.inject({method:'POST',url:base+'/preview',payload:{instruction,timezone:'Asia/Kolkata'}});
    expect(p.json().preview.scope.operation).toBe('check_job_application_emails');
    const bad=await app.inject({method:'POST',url:base,payload:{instruction,timezone:'Asia/Kolkata',confirmed:true,clientRequestId:'r1',accountId:'account-b'}});
    expect(bad.statusCode).toBe(400);
    const created=await app.inject({method:'POST',url:base,payload:{instruction,timezone:'Asia/Kolkata',confirmed:true,clientRequestId:'r1'}});
    expect(created.statusCode).toBe(200);const id=created.json().item.id;
    expect((await app.inject({method:'GET',url:base+'/'+id+'/runs',headers:{'x-user':'other'}})).statusCode).toBe(404);
    expect((await app.inject({method:'POST',url:base+'/device/heartbeat',payload:{installationId:'foreign'}})).statusCode).toBe(400);
    await app.close();
  });
});

it('overlaps fresh scheduler owner and installation reads without admitting invalid actors', async()=>{
  const user={email:'a@example.invalid',product:'flow',sessionVersion:'v2',installationId:'device-a'};
  const request={user,headers:{authorization:'Bearer synthetic'},query:{}};
  let finishUser;
  const row=new Promise(resolve=>{finishUser=resolve;});
  const getDatabase=vi.fn(async()=>({collection:()=>({findOne:()=>row})}));
  const getInstallation=vi.fn(async id=>({installation_id:id,account_id:'account-a',account_email:user.email,product:'flow'}));
  const deps={getDatabase,getInstallation};
  await expect(currentScheduledOwner({...request,user:{...user,supportSession:true}},deps)).rejects.toMatchObject({statusCode:401});
  expect(getDatabase).not.toHaveBeenCalled();expect(getInstallation).not.toHaveBeenCalled();
  const result=currentScheduledOwner(request,deps);
  try {
    await new Promise(resolve=>setImmediate(resolve));
    expect(getInstallation).toHaveBeenCalledExactlyOnceWith('device-a');
  } finally { finishUser({_id:'account-a',email:user.email,status:'active'}); await result; }
  await expect(result).resolves.toEqual({accountId:'account-a',accountEmail:user.email});
});

it('preserves inactive account denial precedence when installation read fails',async()=>{
  const request={user:{email:'a@example.invalid',product:'flow',sessionVersion:'v2',installationId:'device-a'},headers:{authorization:'Bearer synthetic'},query:{}};
  const getDatabase=vi.fn(async()=>({collection:()=>({findOne:async()=>null})}));
  const getInstallation=vi.fn(async()=>{throw Error('installation store unavailable');});
  await expect(currentScheduledOwner(request,{getDatabase,getInstallation})).rejects.toMatchObject({statusCode:401});
  await expect(currentScheduledOwner({...request,user:{email:'a@example.invalid'}},{getDatabase:async()=>({collection:()=>({findOne:async()=>({_id:'account-a',email:'a@example.invalid',status:'active'})})}),getInstallation})).resolves.toEqual({accountId:'account-a',accountEmail:'a@example.invalid'});
});

it('actual task list route waits for both fresh records and refuses mismatched installation before store access',async()=>{
  const user={email:'a@example.invalid',product:'flow',sessionVersion:'v2',installationId:'device-a'};
  const app=Fastify();
  app.addHook('onRequest',async request=>{request.user=user;});
  const store={list:vi.fn(async()=>[])};
  let install;
  const getInstallation=vi.fn(()=>new Promise(resolve=>{install=resolve;}));
  const getDatabase=vi.fn(async()=>({collection:()=>({findOne:async()=>({_id:'account-a',email:user.email,status:'active'})})}));
  await app.register(flowScheduledTaskRoutes,{enabled:()=>true,store,ownerFor:req=>currentScheduledOwner(req,{getDatabase,getInstallation})});
  try {
    const req=Promise.resolve(app.inject({url:'/v1/flow/tasks',headers:{authorization:'Bearer synthetic'}}));
    await vi.waitFor(()=>expect(getInstallation).toHaveBeenCalledOnce(),{timeout:1000});
    expect(store.list).not.toHaveBeenCalled();
    install({installation_id:'device-a',account_id:'different-account',account_email:user.email,product:'flow'});
    expect((await req).statusCode).toBe(401);
    expect(store.list).not.toHaveBeenCalled();
  } finally {await app.close();}
});

it('deleting queued task fences stale Redis jobs and preserves its cancelled history',async()=>{
 const h=fixture(),t=await h.create();await h.store.runNow(owner.accountId,t.id,'queued');const [candidate]=await h.store.reconcile();await h.store.markQueued(candidate);
 await expect(h.store.deleteTask(other.accountId,t.id)).rejects.toMatchObject({statusCode:404});
 const deleted=await h.store.deleteTask(owner.accountId,t.id);expect(deleted).toMatchObject({status:'deleted',nextRunAt:null});expect(await h.second.deleteTask(owner.accountId,t.id)).toEqual(deleted);
 expect(await h.store.lock(candidate)).toBeNull();await h.store.markQueued(candidate);expect(await h.store.reconcile()).toEqual([]);
 expect(await h.store.list(owner.accountId)).toEqual([]);expect(await h.store.listDeleted(owner.accountId)).toMatchObject([{id:t.id,status:'deleted'}]);expect(await h.store.listDeleted(other.accountId)).toEqual([]);
 expect(await h.store.history(owner.accountId,t.id)).toMatchObject([{status:'cancelled',summary:'Schedule deleted before execution.'}]);
 await expect(h.store.resume(owner.accountId,t.id)).rejects.toMatchObject({code:'TASK_DELETED'});await expect(h.store.runNow(owner.accountId,t.id,'new')).rejects.toMatchObject({code:'TASK_DELETED'});
 h.clock.advance(7*24*3600_000);expect(await h.store.reconcile()).toEqual([]);expect(await h.store.history(owner.accountId,t.id)).toHaveLength(1);
});
it('deletion retains exact already-claimed running lease, records real outcome and never retries',async()=>{
 const h=fixture(),t=await h.create();await h.store.runNow(owner.accountId,t.id,'running');const [candidate]=await h.store.reconcile(),claim=await h.store.lock(candidate);
 await h.second.deleteTask(owner.accountId,t.id);expect(await h.store.assertLease(claim.task,claim.run)).toBe(true);
 expect(await h.store.lock(candidate)).toBeNull();expect(await h.store.complete(claim.task,claim.run,{status:'failed',retryable:true,summary:'Read failed'})).toBe(true);expect(await h.store.reconcile()).toEqual([]);
 expect(await h.store.history(owner.accountId,t.id)).toMatchObject([{status:'failed',summary:'Read failed'}]);expect((await h.store.listDeleted(owner.accountId))[0].status).toBe('deleted');
});
it('deleting a waiting device reminder prevents claim and keeps the cancellation receipt',async()=>{
 const h=fixture(),t=await h.create(owner,'Remind me to review notes on 2026-12-25 at 09:30','device-delete');const r=await h.store.runNow(owner.accountId,t.id,'device-run');
 await h.store.heartbeat(owner,'device-a');await h.store.deleteTask(owner.accountId,t.id);expect((await h.store.heartbeat(owner,'device-a')).pending).toEqual([]);expect(await h.store.claimDevice(owner,'device-a',t.id,r.id)).toBeNull();expect(await h.store.history(owner.accountId,t.id)).toMatchObject([{status:'cancelled'}]);
});
it('delete endpoint requires exact confirmation, authenticated owner, and archived history remains available',async()=>{
 const h=fixture(),t=await h.create(),app=Fastify(),base='/v1/flow/tasks',url=base+'/'+t.id+'/delete';
 await app.register(flowScheduledTaskRoutes,{enabled:()=>true,store:h.store,ownerFor:async req=>req.headers['x-user']==='other'?other:owner});try{
 for(const payload of [{},{confirmed:false},{confirmed:true,accountId:'account-a'}])expect((await app.inject({method:'POST',url,payload})).statusCode).toBe(400);
 expect((await app.inject({method:'POST',url,payload:{confirmed:true},headers:{'x-user':'other'}})).statusCode).toBe(404);
 expect((await app.inject({method:'POST',url,payload:{confirmed:true}})).json().item.status).toBe('deleted');
 expect((await app.inject({url:base})).json().items).toEqual([]);const archived=(await app.inject({url:base+'?includeDeleted=1'})).json();expect(archived.deletedItems).toMatchObject([{id:t.id,status:'deleted'}]);
 expect((await app.inject({url:base+'?includeDeleted=1',headers:{'x-user':'other'}})).json().deletedItems).toEqual([]);
 expect((await app.inject({url:base+'/'+t.id+'/runs'})).statusCode).toBe(200);
 }finally{await app.close();}
});

it('deleting an already claimed device review preserves its valid lease and prior runs; cannot claim again',async()=>{
 const h=fixture(),t=await h.create(owner,'Remind me to review notes on 2026-12-25 at 09:30','device-running-delete');const first=await h.store.runNow(owner.accountId,t.id,'first');await h.store.heartbeat(owner,'device-a');const claim=await h.store.claimDevice(owner,'device-a',t.id,first.id);
 await h.store.finishDevice(owner,'device-a',{taskId:t.id,runId:first.id,leaseToken:claim.leaseToken,status:'succeeded',summary:'First review'});await h.store.reconcile();
 const second=await h.store.runNow(owner.accountId,t.id,'second');const active=await h.store.claimDevice(owner,'device-a',t.id,second.id);await h.store.deleteTask(owner.accountId,t.id);
 expect(await h.store.claimDevice(owner,'device-a',t.id,second.id)).toBeNull();await h.store.finishDevice(owner,'device-a',{taskId:t.id,runId:second.id,leaseToken:active.leaseToken,status:'succeeded',summary:'Second review finished'});await h.store.reconcile();
 expect((await h.store.history(owner.accountId,t.id)).map(r=>r.summary).sort()).toEqual(['First review','Second review finished']);expect((await h.store.listDeleted(owner.accountId))[0].status).toBe('deleted');
});

describe('read-only summary grammar',()=>{
  it.each([
    'Every day at 10 PM, check my job application emails and give me a summary.',
    'Please summarize my job application emails daily at 22:00',
    'At 10 PM give me a brief summary of my job application emails every day',
  ])('keeps the approved scope and local clock for %s',instruction=>{
    const now=new Date('2026-01-01T16:00:00Z');
    const plan=previewSchedule(instruction,'Asia/Kolkata',now);
    expect(plan.scope).toEqual(previewSchedule('Check job application emails daily at 10 PM','Asia/Kolkata',now).scope);
    expect(plan.nextRunAt).toBe('2026-01-01T16:30:00.000Z');
  });
  it('keeps public summaries regional and refuses extra actions',()=>{
    expect(previewSchedule('Daily at 8 am review news from India and summarize it','UTC').scope.app).toBe('web');
    expect(()=>previewSchedule('Daily at 8 am check job application emails and forward them','UTC')).toThrow();
  });
});

describe('registered configurable schedule capabilities',()=>{
  it('previews explicit scoped Gmail and topical news in either phrase order and rejects ambiguous or unsafe inputs',()=>{
    const t=new Date('2026-12-22T13:00Z'),zone='Asia/Kolkata';
    const prompts=['Every day at 10 PM, check my Gmail for subject "QA Report" and give me a summary.','Check my Gmail for subject "QA Report" and give me a summary every day at 10 PM.'];
    for(const instruction of prompts){
      const p=previewSchedule(instruction,zone,t);
      expect(p.schedule).toEqual({kind:'daily',time:'22:00'});
      expect(p.scope).toEqual({kind:'cloud_read',app:'gmail',operation:'check_gmail_metadata',filter:'subject',value:'QA Report',query:'newer_than:1d subject:"QA Report"',limit:25});
    }
    expect(previewSchedule('Every Monday at 20:00, check emails from alerts@example.test',zone,t).scope.query).toBe('newer_than:1d from:"alerts@example.test"');
    expect(previewSchedule('Find public news about Java release every day at 8 PM',zone,t).scope).toEqual({kind:'cloud_read',app:'web',operation:'public_topic_news',topic:'Java release',period:'today_utc',limit:6});
    for(const instruction of [
      'Check my Gmail for subject "QA" OR in:anywhere every day at 8 PM',
      'Check my Gmail for subject "QA" and send emails every day at 8 PM',
      'Find news about my customer email every day at 8 PM',
      'Find news about https://private.example every day at 8 PM',
      'Find news about any stocks every day at 8 PM'
    ])expect(()=>previewSchedule(instruction,zone,t)).toThrow();
  });
  it('supports each alias, on <weekday> next-occurrence once (with DST), and trailing exclamation mark',()=>{
    // Tuesday 2026-12-22 13:00Z = 18:30 IST
    const t=new Date('2026-12-22T13:00Z'),zone='Asia/Kolkata';
    expect(previewSchedule('Each day at 9 AM, check my job application emails!',zone,t)).toMatchObject({
      schedule:{kind:'daily',time:'09:00'},
      scope:{kind:'cloud_read',app:'gmail',operation:'check_job_application_emails'},
    });
    expect(previewSchedule('Each Monday at 8 PM, summarize today\'s India news!',zone,t)).toMatchObject({
      schedule:{kind:'weekly',dayOfWeek:1,time:'20:00'},
      scope:{kind:'cloud_read',app:'web',operation:'india_daily_news'},
    });
    // Same-day future (Tuesday 18:30 IST -> Tuesday 22:00 IST)
    expect(previewSchedule('On Tuesday at 10 PM, remind me to rest!',zone,t)).toMatchObject({
      schedule:{kind:'once',localDate:'2026-12-22',time:'22:00'},
      nextRunAt:'2026-12-22T16:30:00.000Z',
    });
    // Same-day past (Tuesday 18:30 IST -> next Tuesday 2026-12-29 09:00 IST)
    expect(previewSchedule('On Tuesday at 9 AM, remind me to rest!',zone,t)).toMatchObject({
      schedule:{kind:'once',localDate:'2026-12-29',time:'09:00'},
      nextRunAt:'2026-12-29T03:30:00.000Z',
    });
    // Next weekday (Wednesday 2026-12-23)
    expect(previewSchedule('On Wednesday at 9 AM, remind me to rest.',zone,t)).toMatchObject({
      schedule:{kind:'once',localDate:'2026-12-23',time:'09:00'},
      nextRunAt:'2026-12-23T03:30:00.000Z',
    });
    // DST spring-forward gap: America/New_York Sunday 2026-03-08 02:30 -> 07:00Z
    expect(previewSchedule('On Sunday at 02:30, remind me to rest','America/New_York',new Date('2026-03-08T00:00Z'))).toMatchObject({
      schedule:{kind:'once',localDate:'2026-03-08',time:'02:30'},
      nextRunAt:'2026-03-08T07:00:00.000Z',
    });
    // DST fall-back repeated minute: America/New_York Sunday 2026-11-01 01:30 -> earliest 05:30Z
    expect(previewSchedule('On Sunday at 01:30, remind me to rest','America/New_York',new Date('2026-11-01T00:00Z'))).toMatchObject({
      schedule:{kind:'once',localDate:'2026-11-01',time:'01:30'},
      nextRunAt:'2026-11-01T05:30:00.000Z',
    });
    // Unsafe/write clauses stay rejected with each / on <weekday>.
    for(const bad of ['Each day at 9 AM, send an email','On Monday at 9 AM, check my emails and delete them','On Monday at 9, remind me to rest','Each Monday at 9 AM, remind me to rest every Tuesday'])
      expect(()=>previewSchedule(bad,zone,t),bad).toThrow();
  });
  it('pins configured Gmail scope at create and passes exact validated scope through queued worker',async()=>{
    const h=fixture(),prompt='Every day at 10 PM, check my Gmail for subject "QA Report"';
    const item=await h.create(owner,prompt,'custom-gmail');
    expect(h.verify).toHaveBeenCalledWith(expect.objectContaining({scope:item.scope,accountId:owner.accountId}));
    const run=await h.store.runNow(owner.accountId,item.id,'run-custom');
    const [candidate]=await h.store.reconcile();
    expect(candidate.runId).toBe(run.id);
    const locked=await h.store.lock(candidate);
    expect(locked.task.scope).toEqual(item.scope);
    // A malicious persisted scope never qualifies as an authorized executor.
    const h2=fixture(),item2=await h2.create(owner,prompt,'custom-tampered');
    await h2.store.runNow(owner.accountId,item2.id,'run-custom-tampered');
    const row=h2.db.collection('flow_scheduled_tasks').docs.get(item2.id);
    row.scope.query='in:anywhere';
    expect(await h2.store.reconcile()).toEqual([]);
    expect(h2.db.collection('flow_scheduled_tasks').docs.get(item2.id).status).toBe('paused');
    expect(h2.db.collection('flow_scheduled_tasks').docs.get(item2.id).activeRun.status).toBe('failed');
  });
});
