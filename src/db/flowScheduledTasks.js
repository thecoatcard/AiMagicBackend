import { createHash,randomUUID } from 'node:crypto';
import { nextOccurrence,previewSchedule,invalid } from '../services/flowSchedule.js';
import { validatedCloudScope } from '../services/flowScheduledCapabilities.js';
const TERMINAL = new Set(['succeeded','failed','cancelled','unknown','handed_off']);
const ACTIVE = new Set(['pending','queued','running','waiting_device']);
const PREVIEW_POLICY_VERSION=1, PREVIEW_TTL_MS=5*60_000, GRANT_TTL_MS=90*86400_000;
const MAX_ATTEMPTS=2, LEASE_MS=90_000, DEVICE_LEASE_MS=120_000, HEARTBEAT_MS=90_000, DEVICE_WAIT_MS=24*3600_000;
const safeCloudScope=scope=>Boolean(validatedCloudScope(scope));
const hasGrant=(t,time)=>t?.grant?.version===PREVIEW_POLICY_VERSION&&t.grant.revision===1&&t.grant.product==='flow'&&typeof t.grant.installationId==='string'&&t.grant.scopeDigest===hash(t.scope,t.schedule,t.timezone,t.connectionBinding??null)&&t.grant.expiresAt instanceof Date&&t.grant.expiresAt>time;
const hash = (...xs) => createHash('sha256').update(JSON.stringify(xs)).digest('hex');
const ISO=v=>v instanceof Date?v.toISOString():v??null;
const err=(statusCode,code,message)=>Object.assign(new Error(message),{statusCode,code});
const safeText=(s,max=1200)=>typeof s==='string'?s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,'').slice(0,max):'';
const opts={writeConcern:{w:'majority'},timeoutMS:5000};
const read={readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000};
function makeRun(t,key,when,now){
  return {id:hash(t.id,key),taskId:t.id,accountId:t.accountId,scheduledAt:new Date(when),createdAt:new Date(now),
    status:t.scope.kind==='device'?'waiting_device':'pending',attempt:0,epoch:0,unread:false,availableAt:new Date(now),
    ...(t.scope.kind==='device'&&{waitUntil:new Date(+now+DEVICE_WAIT_MS)})};
}
const cleanRun=r=>({id:r.id,taskId:r.taskId,scheduledAt:ISO(r.scheduledAt),status:r.status,summary:r.summary??null,error:r.error??null,
  createdAt:ISO(r.createdAt),finishedAt:ISO(r.finishedAt),unread:r.unread===true,late:r.late===true,coalesced:r.coalesced===true});
const cleanTask=(t,unreadCount=0)=>({id:t.id,title:t.title,instruction:t.instruction,timezone:t.timezone,schedule:t.schedule,scope:t.scope,status:t.status,
  nextRunAt:ISO(t.nextRunAt),authorizationExpiresAt:ISO(t.grant?.expiresAt),authorizationVersion:t.grant?.version??null,createdAt:ISO(t.createdAt),updatedAt:ISO(t.updatedAt),unreadCount,
  ...(t.scope?.kind==='device'&&{deviceBound:typeof t.deviceInstallationId==='string',deviceAssignment:'creator'})});
function finishRun(r,outcome,now){
  const status=TERMINAL.has(outcome?.status)?outcome.status:'unknown';
  return {...r,status,summary:safeText(outcome?.summary)||'No confirmed result.',error:safeText(outcome?.error,500)||null,
    finishedAt:new Date(now),unread:true,leaseToken:null,leaseUntil:null,deviceId:null};
}
export function createFlowScheduledStore({getDb,now=()=>new Date(),verifyConnection,verifyGrant,guardTransition}){
  const coll=async()=>{const db=await getDb();return {tasks:db.collection('flow_scheduled_tasks'),runs:db.collection('flow_scheduled_runs'),devices:db.collection('flow_scheduled_devices'),previews:db.collection('flow_scheduled_previews')}};
  const owned=async(accountId,id)=>{const {tasks}=await coll();const t=await tasks.findOne({_id:id,accountId},read);if(!t)throw err(404,'TASK_NOT_FOUND','Task not found.');return t;};
  // Each task has exactly one durable active occurrence/outbox. Every state
  // transition is revision CAS; an expired lease never permits stale completion.
  async function replace(t,changes){
    const {tasks}=await coll(),next={...t,...changes,rev:t.rev+1,updatedAt:now()};
    const result=await tasks.replaceOne({_id:t._id,accountId:t.accountId,rev:t.rev},next,opts);
    return result.modifiedCount===1?next:null;
  }
  async function change(accountId,id,fn){
    for(let i=0;i<8;i++){
      const t=await owned(accountId,id),changes=await fn(t);
      if(!changes)return t;
      const next=await replace(t,changes);if(next)return next;
    }
    throw err(409,'TASK_BUSY','Task changed; please retry.');
  }
  async function ensureIndexes(){
    const {tasks,runs,devices,previews}=await coll();
    await Promise.all([
      tasks.createIndex({accountId:1,clientRequestId:1},{unique:true}),
      tasks.createIndex({status:1,nextRunAt:1}),
      tasks.createIndex({'activeRun.status':1,'activeRun.availableAt':1}),
      tasks.createIndex({accountId:1,deviceInstallationId:1,status:1,'activeRun.status':1}),
      runs.createIndex({accountId:1,taskId:1,createdAt:-1}),
      runs.createIndex({accountId:1,taskId:1,unread:1}),
      devices.createIndex({expiresAt:1},{expireAfterSeconds:0}),
      previews.createIndex({expiresAt:1},{expireAfterSeconds:0}),
    ]);
  }
  function principal(owner){
    return typeof owner?.accountId==='string'&&/^[a-f0-9]{24}$/.test(owner.accountId)&&typeof owner.accountEmail==='string'&&
      typeof owner.installationId==='string'&&owner.installationId.length<=128&&owner.product==='flow';
  }
  const sameOwner=(a,b)=>principal(a)&&principal(b)&&['accountId','accountEmail','installationId','product'].every(key=>a[key]===b[key]);
  const badPreview=()=>err(409,'TASK_PREVIEW_CHANGED','The exact schedule preview is no longer valid. Preview the task again.');
  const previewHash=(owner,descriptor,binding=null)=>hash(PREVIEW_POLICY_VERSION,owner.accountId,owner.accountEmail,owner.installationId,owner.product,descriptor,binding);
  const connectionProof=async(owner,scope)=>{
    if(scope.kind!=='cloud_read'||scope.app!=='gmail')return null;
    let p;try{p=await verifyConnection?.({accountId:owner.accountId,accountEmail:owner.accountEmail,scope,signal:AbortSignal.timeout(15000)});}catch{}
    if(!p||!['connectionId','sessionId','connectionRevision','sessionPolicyFingerprint','toolVersion','schemaDigest'].every(k=>typeof p[k]==='string'&&p[k].length>0&&p[k].length<=250)||! /^[a-f0-9]{64}$/.test(p.sessionPolicyFingerprint)||! /^[a-f0-9]{64}$/.test(p.schemaDigest))throw err(409,'PRIVATE_CONNECTION_REQUIRED','Connect one verified personal Gmail account before scheduling this check.');
    return Object.fromEntries(['connectionId','sessionId','connectionRevision','sessionPolicyFingerprint','toolVersion','schemaDigest'].map(k=>[k,p[k]]));
  };
  async function preview(owner,{instruction,timezone}={},{reauthorize}={}){
    if(!principal(owner))throw err(401,'VERIFIED_DEVICE_REQUIRED','Sign in with a verified installation.');
    const {previews}=await coll(),descriptor=previewSchedule(instruction,timezone,now());
    const binding=await connectionProof(owner,descriptor.scope);
    if(reauthorize&&!sameOwner(await reauthorize(),owner))throw err(401,'UNAUTHORIZED','An active account session is required.');
    const id=randomUUID(),expiresAt=new Date(+now()+PREVIEW_TTL_MS),digest=previewHash(owner,descriptor,binding);
    await previews.insertOne({_id:id,owner:{...owner},descriptor,binding,digest,policyVersion:PREVIEW_POLICY_VERSION,expiresAt,clientRequestId:null},opts);
    return {...descriptor,id,digest,policyVersion:PREVIEW_POLICY_VERSION,expiresAt:expiresAt.toISOString(),
      warnings:[...descriptor.warnings,'Recurring authorization expires after 90 days. A missed recurring schedule runs at most one catch-up check using the current bounded read window; older slots are skipped. One-time occurrences more than 24 hours late expire. DST gaps move to the first valid minute and repeated minutes run once at the earliest instant.']};
  }
  async function confirmPreview(owner,input,{resolveDevice,reauthorize}={}){
    if(!principal(owner)||input?.confirmed!==true||typeof input.previewId!=='string'||typeof input.previewDigest!=='string'||
      !/^[a-f0-9]{64}$/.test(input.previewDigest)||typeof input.clientRequestId!=='string'||! /^[A-Za-z0-9._:-]{1,100}$/.test(input.clientRequestId))throw invalid('Confirm the exact schedule preview and use a valid request ID.');
    const {previews,tasks}=await coll(),existing=await tasks.findOne({accountId:owner.accountId,clientRequestId:input.clientRequestId},read);
    if(existing){if(existing.previewId!==input.previewId||existing.previewDigest!==input.previewDigest||existing.grant?.installationId!==owner.installationId)throw err(409,'IDEMPOTENCY_CONFLICT','This request ID was already used.');return cleanTask(existing,await unread(existing));}
    const row=await previews.findOne({_id:input.previewId},read);
    if(!row||!sameOwner(row.owner,owner)||row.digest!==input.previewDigest||row.policyVersion!==PREVIEW_POLICY_VERSION||row.digest!==previewHash(owner,row.descriptor,row.binding)||
       !(row.expiresAt instanceof Date)||row.expiresAt<=now()||(row.clientRequestId!==null&&row.clientRequestId!==input.clientRequestId))throw badPreview();
    const current=previewSchedule(row.descriptor.instruction,row.descriptor.timezone,now());
    if(previewHash(owner,current,row.binding)!==row.digest||!sameOwner(await reauthorize?.(),owner))throw badPreview();
    const claim=await previews.updateOne({_id:row._id,digest:row.digest,clientRequestId:row.clientRequestId,expiresAt:{$gt:now()}},{$set:{clientRequestId:input.clientRequestId}},opts);
    if(claim.matchedCount!==1)throw badPreview();
    if(!sameOwner(await reauthorize?.(),owner)||row.expiresAt<=now())throw badPreview();
    return create(owner,{instruction:row.descriptor.instruction,timezone:row.descriptor.timezone,confirmed:true,clientRequestId:input.clientRequestId,expectedNextRunAt:row.descriptor.nextRunAt},
      {resolveDevice,reauthorize,verifiedPreview:{id:row._id,digest:row.digest,binding:row.binding,expiresAt:row.expiresAt}});
  }
  async function create(owner,input,{resolveDevice,reauthorize,verifiedPreview}={}){
    const {tasks}=await coll();const {instruction,timezone,clientRequestId,confirmed,expectedNextRunAt}=input??{};
    if(!verifiedPreview||confirmed!==true||typeof clientRequestId!=='string'||! /^[A-Za-z0-9._:-]{1,100}$/.test(clientRequestId))throw invalid('Confirm the task preview and use a valid request ID.');
    // New clients confirm the exact displayed occurrence, not just relative words.
    // Keep legacy request hashes stable for retries from previous app versions.
    if(expectedNextRunAt!==undefined&&(typeof expectedNextRunAt!=='string'||!Number.isFinite(Date.parse(expectedNextRunAt))||new Date(expectedNextRunAt).toISOString()!==expectedNextRunAt))throw invalid('Preview the schedule before confirming.');
    const payloadHash=verifiedPreview?hash(verifiedPreview.id,verifiedPreview.digest):expectedNextRunAt===undefined?hash(instruction,timezone):hash(instruction,timezone,expectedNextRunAt);
    async function deviceBinding(){
      const id=await resolveDevice?.();
      if(typeof id!=='string'||!id||id.length>100)throw err(401,'VERIFIED_DEVICE_REQUIRED','Create device tasks from a signed-in Flow installation.');
      return id;
    }
    async function replay(existing){
      if(existing.payloadHash!==payloadHash)throw err(409,'IDEMPOTENCY_CONFLICT','This request ID was already used.');
      if(existing.scope.kind==='device'&&(!existing.deviceInstallationId||existing.deviceInstallationId!==await deviceBinding()))throw err(409,'DEVICE_BINDING_MISMATCH','This request was originally created on a different Flow installation.');
      return cleanTask(existing,await unread(existing));
    }
    let existing=await tasks.findOne({accountId:owner.accountId,clientRequestId},read);
    if(existing)return replay(existing);
    const previewChanged=()=>err(409,'TASK_PREVIEW_CHANGED','The next run time changed. Preview the schedule again before confirming.');
    const createTime=now();
    if(expectedNextRunAt!==undefined&&new Date(expectedNextRunAt)<=createTime)throw previewChanged();
    const p=previewSchedule(instruction,timezone,createTime),id=randomUUID();
    if(expectedNextRunAt!==undefined&&p.nextRunAt!==expectedNextRunAt)throw previewChanged();
    let connectionId,deviceInstallationId,connectionBinding;
    if(p.scope.kind==='device')deviceInstallationId=await deviceBinding();
    if(p.scope.kind==='cloud_read'&&p.scope.app==='gmail'){
      connectionBinding=await connectionProof(owner,p.scope);if(hash(connectionBinding)!==hash(verifiedPreview.binding))throw badPreview();connectionId=connectionBinding.connectionId;
      if(typeof connectionId!=='string'||!connectionId||connectionId.length>250)throw err(409,'PRIVATE_CONNECTION_REQUIRED','Connect one personal Gmail account before scheduling this check.');
    }
    if(verifiedPreview&&(!sameOwner(await reauthorize?.(),owner)||new Date(p.nextRunAt)<=now()||verifiedPreview.expiresAt<=now()))throw badPreview();
    const grant=verifiedPreview?{version:PREVIEW_POLICY_VERSION,installationId:owner.installationId,product:owner.product,scopeDigest:hash(p.scope,p.schedule,p.timezone,connectionBinding??null),expiresAt:new Date(+now()+GRANT_TTL_MS),revision:1}:null;
    const t={_id:id,id,accountId:owner.accountId,accountEmail:owner.accountEmail,clientRequestId,payloadHash,rev:0,
      title:p.title,instruction:p.instruction,timezone:p.timezone,schedule:p.schedule,scope:p.scope,...(verifiedPreview&&{previewId:verifiedPreview.id,previewDigest:verifiedPreview.digest,grant}),...(connectionId&&{connectionId}),...(connectionBinding&&{connectionBinding}),...(deviceInstallationId&&{deviceInstallationId}),status:'active',
      nextRunAt:new Date(p.nextRunAt),activeRun:null,createdAt:now(),updatedAt:now()};
    try{await tasks.insertOne(t,opts);return cleanTask(t);}
    catch(e){if(e.code!==11000)throw e;existing=await tasks.findOne({accountId:owner.accountId,clientRequestId},read);if(!existing)throw err(409,'IDEMPOTENCY_CONFLICT','This request ID was already used.');return replay(existing);}
  }
  async function unread(t){const {runs}=await coll();return await runs.countDocuments({accountId:t.accountId,taskId:t.id,unread:true},read)+(t.activeRun?.unread&&!await runs.findOne({_id:t.activeRun.id},read)?1:0);}
  async function list(accountId){const {tasks}=await coll();const items=await tasks.find({accountId,status:{$ne:'deleted'}},read).sort({createdAt:-1}).limit(200).toArray();return Promise.all(items.map(async t=>cleanTask(t,await unread(t))));}
  async function listDeleted(accountId){const {tasks}=await coll();const items=await tasks.find({accountId,status:'deleted'},read).sort({updatedAt:-1}).limit(200).toArray();return Promise.all(items.map(async t=>cleanTask(t,await unread(t))));}

  async function history(accountId,id){
    const t=await owned(accountId,id),{runs}=await coll();const items=await runs.find({accountId,taskId:id},read).sort({createdAt:-1}).limit(100).toArray();
    if(t.activeRun&&!items.some(r=>r.id===t.activeRun.id))items.unshift(t.activeRun);
    return items.slice(0,100).map(cleanRun);
  }
  async function markRead(accountId,id,runId){
    await owned(accountId,id);const {runs}=await coll();
    // Final receipt is persisted before clearing the task. Mark active first,
    // then receipt; a concurrent archiver copies only the latest CAS value.
    const t=await change(accountId,id,t=>t.activeRun?.id===runId&&t.activeRun.unread?{activeRun:{...t.activeRun,unread:false}}:null);
    if(t.activeRun?.id===runId&&TERMINAL.has(t.activeRun.status))await archive(t);
    const result=await runs.updateOne({_id:runId,accountId,taskId:id},{$set:{unread:false}},opts);
    if(!result.matchedCount&&t.activeRun?.id!==runId)throw err(404,'RUN_NOT_FOUND','Run not found.');
  }
  async function pause(accountId,id){
    const t=await change(accountId,id,t=>{
      if(t.status!=='active')return null;
      const r=t.activeRun, cancel=r&&(['pending','queued','waiting_device'].includes(r.status)&&!r.leaseToken||r.status==='running'&&r.dispatchState==='not_dispatched'||r.status==='running'&&t.scope.kind==='device');
      return {status:'paused',nextRunAt:null,...(cancel&&{activeRun:finishRun(r,{status:'cancelled',summary:'Task paused before execution.'},now())})};
    });return cleanTask(t,await unread(t));
  }
  // Irreversible schedule removal, not history destruction. A revision CAS
  // fences published jobs and unclaimed device reminders. A previously claimed
  // exact lease may finish, but deleted schedules never dispatch or retry.
  async function deleteTask(accountId,id){
    const t=await change(accountId,id,t=>{
      if(t.status==='deleted')return null;
      const r=t.activeRun,cancel=r&&(['pending','queued','waiting_device'].includes(r.status)&&!r.leaseToken||r.status==='running'&&r.dispatchState==='not_dispatched'||r.status==='running'&&t.scope.kind==='device');
      return {status:'deleted',nextRunAt:null,...(cancel&&{activeRun:finishRun(r,{status:'cancelled',summary:'Schedule deleted before execution.'},now())})};
    });return cleanTask(t,await unread(t));
  }
  async function resume(accountId,id){
    const t=await change(accountId,id,t=>{
      if(t.status==='deleted')throw err(409,'TASK_DELETED','This schedule was deleted and cannot be resumed.');
      if(t.status!=='paused')return null;
      if(!hasGrant(t,now()))throw err(409,'TASK_REVIEW_REQUIRED','Review a new schedule before running this old or expired authorization.');
      const at=nextOccurrence(t.schedule,t.timezone,now());
      if(!at)return {status:'completed',nextRunAt:null};
      return {status:'active',nextRunAt:at};
    });return cleanTask(t,await unread(t));
  }
  async function archive(t){
    if(!t.activeRun||!TERMINAL.has(t.activeRun.status))return t;
    const {runs}=await coll(),r=t.activeRun;
    // Persist receipt first. Duplicate and lost acknowledgment remain harmless.
    await runs.updateOne({_id:r.id},{$setOnInsert:{...r,_id:r.id}}, {upsert:true,...opts});
    if(!r.unread)await runs.updateOne({_id:r.id,accountId:t.accountId},{$set:{unread:false}},opts);
    return await replace(t,{activeRun:null,...(t.schedule.kind==='once'&&t.status==='active'&&!t.nextRunAt&&{status:'completed'})})||t;
  }
  async function runNow(accountId,id,clientRequestId){
    if(typeof clientRequestId!=='string'||! /^[A-Za-z0-9._:-]{1,100}$/.test(clientRequestId))throw invalid('Use a valid request ID.');
    let t=await owned(accountId,id);const runId=hash(id,'manual:'+clientRequestId),{runs}=await coll();
    for(let i=0;i<8;i++){
      if(t.activeRun?.id===runId)return cleanRun(t.activeRun);
      const existing=await runs.findOne({_id:runId,accountId,taskId:id},read);if(existing)return cleanRun(existing);
      if(t.activeRun&&TERMINAL.has(t.activeRun.status)){await archive(t);t=await owned(accountId,id);continue;}
      if(t.status==='deleted')throw err(409,'TASK_DELETED','This schedule was deleted and cannot run.');
      if(!hasGrant(t,now()))throw err(409,'TASK_REVIEW_REQUIRED','Review a new schedule before running this old or expired authorization.');
      if(t.status!=='active')throw err(409,'TASK_NOT_ACTIVE','Resume this task before running it.');
      if(t.activeRun)throw err(409,'TASK_IN_PROGRESS','This task already has an unfinished run.');
      if(t.scope.kind==='cloud_read'&&!safeCloudScope(t.scope))throw invalid('This saved task scope is invalid. Review it before running.');
      const r=makeRun(t,'manual:'+clientRequestId,now(),now());
      const next=await replace(t,{activeRun:r});if(next)return cleanRun(r);
      t=await owned(accountId,id);
    }throw err(409,'TASK_BUSY','Task changed; please retry.');
  }
  async function reconcile({limit=50}={}){
    const {tasks}=await coll(),time=now();
    const rows=await tasks.find({$or:[{status:'active',nextRunAt:{$lte:time},activeRun:null},{'activeRun.status':{$in:[...TERMINAL]}},{'activeRun.status':'waiting_device','activeRun.waitUntil':{$lte:time}},{'activeRun.status':'running','activeRun.leaseUntil':{$lte:time}},{status:'active','activeRun.status':{$in:['pending','queued']},'activeRun.availableAt':{$lte:time},$or:[{'activeRun.publishAfter':null},{'activeRun.publishAfter':{$lte:time}}]}]},read).sort({updatedAt:1}).limit(limit).toArray();
    const candidates=[];
    for(let t of rows){
      if(t.status==='active'&&!hasGrant(t,time)&&(!t.activeRun||!TERMINAL.has(t.activeRun.status))){
        const r=t.activeRun??(t.nextRunAt instanceof Date&&t.nextRunAt<=time?makeRun({...t,scope:t.scope??{kind:'cloud_read'}},'held:'+t.nextRunAt.toISOString(),t.nextRunAt,time):null);await replace(t,{status:'paused',nextRunAt:null,...(r&&{activeRun:finishRun(r,{status:r.dispatchState==='started'||r.status==='running'&&r.dispatchState!=='not_dispatched'?'unknown':'failed',summary:'This old or expired task authorization requires review. No new action was started.'},time)})});continue;
      }
      if(t.activeRun&&TERMINAL.has(t.activeRun.status)){t=await archive(t);if(t.activeRun)continue;}
      if(!t.activeRun&&t.status==='active'&&t.nextRunAt&&t.nextRunAt<=time){
        const when=t.nextRunAt;
        // A malformed persisted recurrence must not repeatedly prevent the
        // queue sweep from reaching other valid tasks. Pause only that task
        // and persist a truthful failed occurrence for the owner to review.
        let nextRunAt;
        try {
          if(!(when instanceof Date)||!Number.isFinite(+when)||!t.scope||
             !(t.scope.kind==='cloud_read'&&safeCloudScope(t.scope)||t.scope.kind==='device'&&['review_reminder','review_handoff'].includes(t.scope.operation)))throw invalid('Stored task could not be verified.');
          nextRunAt=nextOccurrence(t.schedule,t.timezone,time);
        }catch{
          const failed=makeRun({...t,scope:t.scope??{kind:'cloud_read'}},'invalid-schedule:'+String(when),time,time);
          await replace(t,{status:'paused',nextRunAt:null,activeRun:finishRun(failed,{status:'failed',summary:'This saved schedule is invalid. It was paused without running.',error:'Review the schedule before enabling it again.'},time)});
          continue;
        }
        const r={...makeRun(t,'schedule:'+when.toISOString(),when,time),late:+time-+when>=60_000,coalesced:t.schedule.kind!=='once'&&nextOccurrence(t.schedule,t.timezone,when)<=time};
        // One missed recurring occurrence only. A very late one-time task expires.
        const occurrence=t.schedule.kind==='once'&&+time-+when>DEVICE_WAIT_MS?finishRun(r,{status:'failed',summary:'The one-time schedule expired while offline. No action was started.'},time):r;
        t=await replace(t,{activeRun:occurrence,nextRunAt})||null;if(!t)continue;
      }
      if(!t.activeRun)continue;
      let r=t.activeRun;
      if(['pending','queued'].includes(r.status)&&t.scope?.kind==='cloud_read'&&!safeCloudScope(t.scope)){
        await replace(t,{status:'paused',nextRunAt:null,activeRun:finishRun(r,{status:'failed',summary:'This saved task scope is invalid. It was paused without running.',error:'Review the schedule before enabling it again.'},time)});
        continue;
      }
      if(r.status==='waiting_device'&&r.waitUntil<=time){
        await replace(t,{activeRun:finishRun(r,{status:'failed',summary:'No signed-in device reviewed this reminder before it expired.',error:'Device review expired.'},time)});continue;
      }
      if(r.status==='running'&&r.leaseUntil<=time){
        if(r.dispatchState==='not_dispatched'&&t.scope.kind==='cloud_read'&&safeCloudScope(t.scope)&&r.attempt<MAX_ATTEMPTS&&t.status==='active'){
          r={...r,status:'pending',availableAt:time,publishAfter:null,leaseToken:null,leaseUntil:null};
          t=await replace(t,{activeRun:r})||null;if(!t)continue;
        }else{await replace(t,{activeRun:finishRun(r,{status:'unknown',summary:'Execution lease expired; result was not confirmed.'},time)});continue;}
      }
      if(t.status==='active'&&t.scope.kind==='cloud_read'&&['pending','queued'].includes(r.status)&&r.availableAt<=time)candidates.push({taskId:t.id,runId:r.id,epoch:r.epoch});
    }return candidates;
  }
  async function markQueued(candidate){
    const {tasks}=await coll();const t=await tasks.findOne({_id:candidate.taskId},read);const r=t?.activeRun;
    if(r?.id===candidate.runId&&r.epoch===candidate.epoch&&['pending','queued'].includes(r.status))await replace(t,{activeRun:{...r,status:'queued',publishAfter:new Date(+now()+30_000)}});
  }
  async function lock(candidate){
    const {tasks}=await coll();
    // Publication can update the revision before the worker claims the same run.
    // Retry that CAS conflict, but never claim a different run or epoch.
    for(let i=0;i<8;i++){
      const t=await tasks.findOne({_id:candidate.taskId},read),r=t?.activeRun,time=now();
      if(!r||t.status!=='active'||!hasGrant(t,time)||t.scope.kind!=='cloud_read'||!safeCloudScope(t.scope)||r.id!==candidate.runId||r.epoch!==candidate.epoch||!['pending','queued'].includes(r.status)||r.availableAt>time||r.attempt>=MAX_ATTEMPTS)return null;
      const changed=await replace(t,{activeRun:{...r,status:'running',dispatchState:'not_dispatched',attempt:r.attempt+1,epoch:r.epoch+1,leaseToken:randomUUID(),leaseUntil:new Date(+time+LEASE_MS)}});
      if(changed)return {task:changed,run:changed.activeRun};
    }
    return null;
  }
  async function guardedReplace(t,changes){
    if(typeof guardTransition!=='function')return null;
    const next={...t,...changes,rev:t.rev+1,updatedAt:now()};
    return guardTransition(t,next,now);
  }
  async function complete(task,run,outcome){
    const t=await owned(task.accountId,task.id),r=t.activeRun,time=now();
    if(!r||r.id!==run.id||r.status!=='running'||r.epoch!==run.epoch||r.leaseToken!==run.leaseToken||r.leaseUntil<=time)return false;
    const denied=()=>finishRun(r,{status:r.dispatchState==='started'?'unknown':'cancelled',summary:'Task authorization changed. No private result was retained.'},now());
    if(t.status!=='active'||!hasGrant(t,time)||await verifyGrant?.(t)!==true)return !!await replace(t,{activeRun:denied()});
    if(r.dispatchState==='not_dispatched'&&outcome?.retryable===true&&outcome.status==='failed'&&t.scope.kind==='cloud_read'&&safeCloudScope(t.scope)&&r.attempt<MAX_ATTEMPTS){
      const next=await guardedReplace(t,{activeRun:{...r,status:'pending',availableAt:new Date(+time+30_000),publishAfter:null,leaseToken:null,leaseUntil:null}});
      return !!next;
    }
    const safeOutcome=r.coalesced&&outcome?.summary?{...outcome,summary:'Missed recurring slots were coalesced into one current-window check. '+outcome.summary}:outcome;
    if(await guardedReplace(t,{activeRun:finishRun(r,safeOutcome,time)}))return true;
    // The authorization transaction did not positively commit. Never write the
    // private result outside it. If the original lease still exists, retain a
    // neutral outcome only. Ambiguous committed receipts are not overwritten.
    const current=await owned(task.accountId,task.id),active=current.activeRun;
    if(!sameLease(current,active,run))return false;
    return !!await replace(current,{activeRun:finishRun(active,{status:active.dispatchState==='started'?'unknown':'cancelled',summary:'Task authorization or publication could not be confirmed. No private result was retained.'},now())});
  }
  const sameLease=(t,r,run)=>t.status==='active'&&r?.status==='running'&&r.id===run.id&&r.epoch===run.epoch&&r.leaseToken===run.leaseToken&&r.leaseUntil>now();
  async function assertLease(task,run){
    const t=await owned(task.accountId,task.id),r=t.activeRun;
    return !!(sameLease(t,r,run)&&hasGrant(t,now())&&await verifyGrant?.(t)===true);
  }
  async function beginDispatch(task,run){
    if(!await assertLease(task,run))return false;
    const t=await owned(task.accountId,task.id),r=t.activeRun;
    if(!sameLease(t,r,run)||r.dispatchState!=='not_dispatched'||!hasGrant(t,now()))return false;
    const changed=await guardedReplace(t,{activeRun:{...r,dispatchState:'started',dispatchAt:now()}});
    if(!changed)return false;
    const fresh=await owned(task.accountId,task.id),active=fresh.activeRun;
    if(fresh.rev!==changed.rev||!sameLease(fresh,active,run)||active.dispatchState!=='started'||!hasGrant(fresh,now()))return false;
    return await verifyGrant?.(fresh)===true&&sameLease(fresh,active,run)&&hasGrant(fresh,now());
  }
  async function heartbeat(owner,installationId){
    const {devices,tasks}=await coll(),expiresAt=new Date(+now()+HEARTBEAT_MS);
    await devices.updateOne({_id:hash(owner.accountId,installationId)},{$set:{accountId:owner.accountId,installationId,expiresAt}}, {upsert:true,...opts});
    const pending=await tasks.find({accountId:owner.accountId,deviceInstallationId:installationId,status:'active','activeRun.status':'waiting_device','activeRun.waitUntil':{$gt:now()}},read).limit(50).toArray();
    return {expiresAt:expiresAt.toISOString(),pending:pending.filter(t=>hasGrant(t,now())&&t.grant.installationId===installationId).map(t=>({taskId:t.id,runId:t.activeRun.id}))};
  }
  async function claimDevice(owner,installationId,id,runId){
    const {devices}=await coll(),time=now();if(!await devices.findOne({_id:hash(owner.accountId,installationId),expiresAt:{$gt:time}},read))throw err(409,'DEVICE_OFFLINE','Refresh the signed-in device before claiming.');
    let claimed=false;
    const t=await change(owner.accountId,id,t=>{
      claimed=false;
      const r=t.activeRun;if(t.status!=='active'||!hasGrant(t,now())||t.grant.installationId!==installationId||t.scope.kind!=='device'||t.deviceInstallationId!==installationId||r?.id!==runId||r.status!=='waiting_device'||r.waitUntil<=now())return null;
      claimed=true;return {activeRun:{...r,status:'running',epoch:r.epoch+1,attempt:r.attempt+1,deviceId:installationId,leaseToken:randomUUID(),leaseUntil:new Date(+now()+DEVICE_LEASE_MS)}};
    });
    return claimed&&t.activeRun?.deviceId===installationId?{task:cleanTask(t),run:cleanRun(t.activeRun),leaseToken:t.activeRun.leaseToken,expiresAt:ISO(t.activeRun.leaseUntil)}:null;
  }
  async function finishDevice(owner,installationId,{taskId,runId,leaseToken,status,summary,error}){
    if(!TERMINAL.has(status)||typeof leaseToken!=='string'||typeof summary!=='string')throw invalid('Invalid reviewed device result.');
    let done=false;
    await change(owner.accountId,taskId,t=>{
      done=false;
      const r=t.activeRun;if(t.status!=='active'||!hasGrant(t,now())||t.grant.installationId!==installationId||t.scope.kind!=='device'||t.deviceInstallationId!==installationId||r?.id!==runId||r.status!=='running'||r.deviceId!==installationId||r.leaseToken!==leaseToken||r.leaseUntil<=now())return null;
      if((t.scope.operation==='review_handoff'&&status==='succeeded')||(t.scope.operation==='review_reminder'&&status==='handed_off'))throw invalid('A device handoff cannot report an unexecuted task as successful.');
      done=true;return {activeRun:finishRun(r,{status,summary,error},now())};
    });
    if(!done)throw err(409,'STALE_DEVICE_LEASE','Device review lease has expired or changed.');
  }
  return {ensureIndexes,preview,confirmPreview,list,listDeleted,history,markRead,pause,resume,deleteTask,runNow,reconcile,markQueued,lock,complete,assertLease,beginDispatch,heartbeat,claimDevice,finishDevice};
}
