import { getDb } from '../db/client.js';
import { createFlowScheduledStore } from '../db/flowScheduledTasks.js';
import { previewSchedule } from '../services/flowSchedule.js';
import { config } from '../config.js';
import { getActiveInstallation } from '../db/installations.js';
const unauthorized=()=>Object.assign(new Error('An active account session is required.'),{statusCode:401,code:'UNAUTHORIZED'});
const invalid=()=>Object.assign(new Error('Invalid request.'),{statusCode:400,code:'INVALID_REQUEST'});
function validId(id){return typeof id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(id);}
function bodyKeys(body,keys){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!keys.includes(key)))throw invalid();
  return body;
}
export async function currentScheduledOwner(request,{getDatabase=getDb,getInstallation=getActiveInstallation}={}){
  const user=request.user;
  // Reject URL tokens, support impersonations and staff mobile sessions.
  if(!user?.email||!request.headers.authorization?.startsWith('Bearer ')||user.impersonated||user.supportSession||user.sessionClient==='admin-mobile'||Object.hasOwn(request.query??{},'token'))throw unauthorized();
  if(user.sessionVersion==='v2'&&!user.installationId)throw unauthorized();
  // Both keys come from the authenticated session. Start the independent
  // fresh installation lookup while the owner row is being fetched, but
  // settle its error so an inactive/missing owner still takes precedence.
  const installationRead=user.sessionVersion==='v2'&&user.installationId
    ? Promise.resolve().then(()=>getInstallation(user.installationId)).then(value=>({value}),error=>({error}))
    : null;
  const db=await getDatabase(),row=await db.collection('users').findOne({email:user.email},{projection:{_id:1,email:1,status:1,deleted_at:1}});
  if(!row||row.status!=='active'||row.deleted_at)throw unauthorized();
  const accountId=row._id.toString();
  // A freshly read installation must still bind the stable account ID.
  if(installationRead){
    const result=await installationRead;
    if(Object.hasOwn(result,'error'))throw result.error;
    const installation=result.value;
    if(!installation||installation.installation_id!==user.installationId||installation.account_email!==row.email.toLowerCase()||String(installation.account_id??'')!==accountId||installation.product!==user.product)throw unauthorized();
  }
  return {accountId,accountEmail:row.email};
}
export async function currentScheduledDevice(request,owner,{getInstallation=getActiveInstallation}={}){
  const u=request.user;
  if(u?.impersonated||u?.supportSession||u?.product!=='flow'||u.sessionVersion!=='v2'||!u.installationId)throw unauthorized();
  const installation=await getInstallation(u.installationId);
  if(!installation||installation.installation_id!==u.installationId||installation.product!=='flow'||installation.account_email!==owner.accountEmail.toLowerCase()||
      String(installation.account_id??'')!==owner.accountId)throw unauthorized();
  return installation.installation_id;
}
export const flowScheduledStore=createFlowScheduledStore({getDb,verifyConnection:async args=>(await import('../services/flowScheduledExecution.js')).resolveFlowScheduledGmailConnection(args)});
export async function flowScheduledTaskRoutes(fastify,{enabled=()=>config.flowScheduledTasksEnabled,store=flowScheduledStore,ownerFor=currentScheduledOwner,deviceFor=currentScheduledDevice}={}){
  fastify.addHook('onRequest',async(_request,reply)=>{if(!enabled())return reply.code(404).send({ok:false,code:'TASKS_DISABLED',error:'Scheduled tasks are disabled.'});});
  const route=(method,url,handler)=>fastify.route({method,url,bodyLimit:8192,handler:async(request,reply)=>{
    try{
      const owner=await ownerFor(request);
      for(const id of Object.values(request.params??{}))if(!validId(id))throw invalid();
      return {ok:true,...await handler(request,owner)};
    }catch(e){
      const status=[400,401,403,404,409].includes(e?.statusCode)?e.statusCode:503;
      return reply.code(status).send({ok:false,code:status===503?'TASK_SERVICE_UNAVAILABLE':e.code??'INVALID_REQUEST',error:status===503?'Scheduled task service is temporarily unavailable.':e.message});
    }
  }});
  const base='/v1/flow/tasks';
  route('POST',base+'/preview',async(req)=>{const b=bodyKeys(req.body,['instruction','timezone']);return {preview:previewSchedule(b.instruction,b.timezone)};});
  route('POST',base,async(req,owner)=>({item:await store.create(owner,bodyKeys(req.body,['instruction','timezone','confirmed','clientRequestId','expectedNextRunAt']),{resolveDevice:()=>deviceFor(req,owner)})}));
  route('GET',base,async(req,owner)=>({items:await store.list(owner.accountId),...(req.query?.includeDeleted==='1'&&{deletedItems:await store.listDeleted(owner.accountId)})}));
  route('GET',base+'/:id/runs',async(req,owner)=>({items:await store.history(owner.accountId,req.params.id)}));
  for(const action of ['pause','resume'])route('POST',base+'/:id/'+action,async(req,owner)=>{bodyKeys(req.body??{},[]);return {item:await store[action](owner.accountId,req.params.id)};});
  route('POST',base+'/:id/delete',async(req,owner)=>{const b=bodyKeys(req.body,['confirmed']);if(b.confirmed!==true)throw invalid();return {item:await store.deleteTask(owner.accountId,req.params.id)};});
  route('POST',base+'/:id/run-now',async(req,owner)=>({run:await store.runNow(owner.accountId,req.params.id,bodyKeys(req.body,['clientRequestId']).clientRequestId)}));
  route('POST',base+'/:id/runs/:runId/read',async(req,owner)=>{bodyKeys(req.body??{},[]);await store.markRead(owner.accountId,req.params.id,req.params.runId);return {};});
  route('POST',base+'/device/heartbeat',async(req,owner)=>{bodyKeys(req.body??{},[]);return store.heartbeat(owner,await deviceFor(req,owner));});
  route('POST',base+'/device/claim',async(req,owner)=>{const b=bodyKeys(req.body,['taskId','runId']);if(!validId(b.taskId)||!validId(b.runId))throw invalid();return {claim:await store.claimDevice(owner,await deviceFor(req,owner),b.taskId,b.runId)};});
  route('POST',base+'/device/finish',async(req,owner)=>{const b=bodyKeys(req.body,['taskId','runId','leaseToken','status','summary','error']);if(!validId(b.taskId)||!validId(b.runId))throw invalid();await store.finishDevice(owner,await deviceFor(req,owner),b);return {};});
}
