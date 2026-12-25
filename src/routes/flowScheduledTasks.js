import { getDb } from '../db/client.js';
import { createFlowScheduledStore } from '../db/flowScheduledTasks.js';
import { config } from '../config.js';
import { validateInstallationAccessToken } from '../auth/v2Session.js';
import { getActiveInstallation } from '../db/installations.js';
import { ObjectId } from 'mongodb';
import { createScheduledGrantTransition } from '../db/flowScheduledGrantTransition.js';
import { scheduledCapabilityCatalog } from '../services/flowScheduledCapabilities.js';
import { SCHEDULE_CLARIFICATION_MESSAGE } from '../services/flowSchedule.js';
const unauthorized=()=>Object.assign(new Error('An active account session is required.'),{statusCode:401,code:'UNAUTHORIZED'});
const invalid=()=>Object.assign(new Error('Invalid request.'),{statusCode:400,code:'INVALID_REQUEST'});
function validId(id){return typeof id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(id);}
function bodyKeys(body,keys){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!keys.includes(key)))throw invalid();
  return body;
}
// Test16 sent instruction/time/confirmation directly. Recognize only the
// exact old wire for an upgrade diagnostic, never convert it into a grant.
function isLegacyConfirmedSchedule(body){
  return body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).every(k=>['instruction','timezone','confirmed','clientRequestId','expectedNextRunAt'].includes(k))&&
    typeof body.instruction==='string'&&body.instruction.length>0&&body.instruction.length<=500&&typeof body.timezone==='string'&&body.timezone.length>0&&body.timezone.length<=100&&
    body.confirmed===true&&typeof body.clientRequestId==='string'&&/^[A-Za-z0-9._:-]{1,100}$/.test(body.clientRequestId)&&
    (body.expectedNextRunAt===undefined||typeof body.expectedNextRunAt==='string'&&Number.isFinite(Date.parse(body.expectedNextRunAt))&&new Date(body.expectedNextRunAt).toISOString()===body.expectedNextRunAt);
}
const legacyScheduleUpgrade=()=>Object.assign(Error('Update the app and review the exact schedule preview before confirming.'),{statusCode:409,code:'TASK_PREVIEW_UPGRADE_REQUIRED'});
export async function currentScheduledOwner(request,{validateIdentity=token=>validateInstallationAccessToken(token,{requireVerifiedIdentity:true})}={}){
  const user=request.user,auth=request.headers?.authorization;
  if(user?.sessionVersion!=='v2'||user.product!=='flow'||user.impersonated||user.supportSession||user.sessionClient==='admin-mobile'||
    typeof auth!=='string'||!/^Bearer [^\s]+$/.test(auth)||Object.hasOwn(request.query??{},'token'))throw unauthorized();
  const live=await validateIdentity(auth.slice(7));
  if(live?.valid!==true||typeof live.verifiedAccountId!=='string'||! /^[a-f0-9]{24}$/.test(live.verifiedAccountId)||live.accountId!==live.verifiedAccountId||
    live.accountId!==user.accountId||live.installationId!==user.installationId||!validId(live.installationId)||live.product!==user.product||
    typeof live.email!=='string'||typeof user.email!=='string'||live.email.toLowerCase()!==user.email.toLowerCase())throw unauthorized();
  return Object.freeze({accountId:live.accountId,accountEmail:live.email.toLowerCase(),installationId:live.installationId,product:live.product});
}
export async function currentScheduledDevice(request,owner,deps){
  const live=await currentScheduledOwner(request,deps);
  if(live.accountId!==owner.accountId||live.accountEmail!==owner.accountEmail||live.installationId!==owner.installationId||live.product!==owner.product)throw unauthorized();
  return live.installationId;
}
async function verifyScheduledGrant(task){
  const install=await getActiveInstallation(task.grant.installationId,{authoritative:true});
  if(!install||String(install.account_id)!==task.accountId||install.account_email!==task.accountEmail||install.product!=='flow')return false;
  const db=await getDb(),owner=await db.collection('users').findOne({_id:new ObjectId(task.accountId),status:'active',email:task.accountEmail},{readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000});
  return !!owner&&!owner.deleted_at;
}
export const flowScheduledStore=createFlowScheduledStore({getDb,guardTransition:createScheduledGrantTransition({getDb}),verifyGrant:verifyScheduledGrant,verifyConnection:async args=>(await import('../services/flowScheduledExecution.js')).resolveFlowScheduledGmailConnection(args)});
export async function flowScheduledTaskRoutes(fastify,{enabled=()=>config.flowScheduledTasksEnabled,store=flowScheduledStore,ownerFor=currentScheduledOwner,deviceFor=currentScheduledDevice}={}){
  fastify.addHook('onRequest',async(_request,reply)=>{if(!enabled())return reply.code(404).send({ok:false,code:'TASKS_DISABLED',error:'Scheduled tasks are disabled.'});});
  const sameOwner=(a,b)=>a&&b&&['accountId','accountEmail','installationId','product'].every(k=>a[k]===b[k]);
  const route=(method,url,handler)=>fastify.route({method,url,bodyLimit:8192,handler:async(request,reply)=>{
    try{
      const owner=await ownerFor(request);
      for(const id of Object.values(request.params??{}))if(!validId(id))throw invalid();
      const result=await handler(request,owner);
      if(method==='GET'||url.endsWith('/preview'))if(!sameOwner(owner,await ownerFor(request)))throw unauthorized();
      return {ok:true,...result};
    }catch(e){
      const status=[400,401,403,404,409].includes(e?.statusCode)?e.statusCode:503;
      return reply.code(status).send({ok:false,code:status===503?'TASK_SERVICE_UNAVAILABLE':e.code??'INVALID_REQUEST',error:status===503?'Scheduled task service is temporarily unavailable.':e.clarification?SCHEDULE_CLARIFICATION_MESSAGE:e.message,...(e.clarification&&{clarification:e.clarification})});
    }
  }});
  const base='/v1/flow/tasks';
  route('GET',base+'/capabilities',async()=>({catalog:scheduledCapabilityCatalog()}));
  route('POST',base+'/preview',async(req,owner)=>{const b=bodyKeys(req.body,['instruction','timezone']);return {preview:await store.preview(owner,b,{reauthorize:()=>ownerFor(req)})};});
  route('POST',base,async(req,owner)=>{if(isLegacyConfirmedSchedule(req.body))throw legacyScheduleUpgrade();return {item:await store.confirmPreview(owner,bodyKeys(req.body,['previewId','previewDigest','confirmed','clientRequestId']),{resolveDevice:()=>deviceFor(req,owner),reauthorize:()=>ownerFor(req)})};});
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
