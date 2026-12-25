import { describe,it,expect } from 'vitest';
import Fastify from 'fastify';
import {MongoClient,ObjectId} from 'mongodb';
import {randomUUID,createHash} from 'node:crypto';
import {flowScheduledTaskRoutes,currentScheduledOwner} from '../../src/routes/flowScheduledTasks.js';
import {createFlowScheduledStore} from '../../src/db/flowScheduledTasks.js';
import {previewSchedule} from '../../src/services/flowSchedule.js';

const catalogIds=['check_job_application_emails','check_gmail_metadata','india_daily_news','public_topic_news','review_reminder','review_handoff'];
const base='/v1/flow/tasks',uri=process.env.GATEWAY_TEST_ACTION_MONGO_URL;
const allowed=/^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=qa14&directConnection=true$/.test(uri??'');
const common=['time','recurrence','timezone'];
function reason(text,timezone='UTC'){try{previewSchedule(text,timezone,new Date('2026-12-25T10:00:00Z'));throw Error('Unexpected schedule');}catch(e){return e.clarification;}}
describe('G4 authoritative task clarification',()=>{
 it('classifies invalid schedules with closed fixed reasons and never expands mixed scope',()=>{
  for(const [text,zone,code,fields] of [
    ['Check my job application emails every day','UTC','missing_time',['time']],
    ['Check my job application emails at 8 PM','UTC','missing_recurrence',['recurrence']],
    ['Check Gmail every day at 20:00','UTC','missing_filter',['filter']],
    ['Check my job application emails every day at 8','UTC','ambiguous_clock',['time']],
    ['Check my job application emails every day at 20:00','Invalid/Zone','ambiguous_zone',['timezone']],
    ['Check my job application emails every day at 8 PM at 9 PM','UTC','multiple_clocks',['time']],
    ['Every evening at 9 AM check my job application emails','UTC','conflict',['time']],
    ['Every day at 20:00 send email','UTC','prohibited',[]],
    ['Find news about Java and send it every day at 20:00','UTC','prohibited',[]],
    ['Do not check Gmail every day at 20:00','UTC','negated',[]],
    ['Check Notion every day at 20:00','UTC','unsupported',['capability']],
    ['Remind me to review notes today at 09:00','UTC','expired',['date','time']]
  ])expect(reason(text,zone),text).toEqual({version:1,reason:code,requiredFields:fields});
 });
});
describe.skipIf(!allowed)('G4 authenticated actual Fastify and disposable replica',()=>{
 it('returns fixed advisory catalog and typed invalid preview without issuing private rows, exact confirmed preview stays fenced',async()=>{
 const client=await MongoClient.connect(uri),dbName='flow_g4_tasks_'+randomUUID().replaceAll('-',''),db=client.db(dbName),app=Fastify();
 const ids=[new ObjectId(),new ObjectId()],inst=['fixture-install-a','fixture-install-b'],emails=['fixture-a@example.invalid','fixture-b@example.invalid'];
 const claims=ids.map((id,i)=>({valid:true,accountId:String(id),verifiedAccountId:String(id),installationId:inst[i],product:'flow',email:emails[i],sessionVersion:'v2'}));let current=0,time=Date.parse('2099-12-25T10:00:00Z'),providerCalls=0,block=false;
 const validateIdentity=async token=>{if(token!=='local-fixture')return null;const c=claims[current],row=await db.collection('users').findOne({_id:new ObjectId(c.accountId),status:'active'}),i=await db.collection('installations').findOne({installation_id:c.installationId,state:'active'});return row&&i?c:null;};
 try{await db.collection('users').insertMany(ids.map((_id,i)=>({_id,status:'active',email:emails[i]})));await db.collection('installations').insertMany(inst.map((installation_id,i)=>({installation_id,account_id:String(ids[i]),state:'active'})));
 const store=createFlowScheduledStore({getDb:async()=>db,now:()=>new Date(time),verifyConnection:async()=>{providerCalls++;if(block)current=1;return {connectionId:'fixture-private',sessionId:'fixture-session',connectionRevision:'2099-12-25T09:00:00Z',sessionPolicyFingerprint:'a'.repeat(64),toolVersion:'v1',schemaDigest:'b'.repeat(64)};},verifyGrant:async()=>true});
 await store.ensureIndexes();app.addHook('preHandler',async req=>{req.user=req.headers.authorization==='Bearer local-fixture'?claims[current]:null;});
 const ownerFor=req=>currentScheduledOwner(req,{validateIdentity});await app.register(flowScheduledTaskRoutes,{enabled:()=>true,store,ownerFor,deviceFor:async req=>(await ownerFor(req)).installationId});
 const call=(method,path,payload,auth=true)=>app.inject({method,url:base+path,...(payload&&{payload}),headers:auth?{authorization:'Bearer local-fixture'}:{}});
 expect((await call('GET','/capabilities',null,false)).statusCode).toBe(401);const cat=(await call('GET','/capabilities')).json();
 expect(cat.ok).toBe(true);expect(cat.catalog.capabilities.map(x=>x.id)).toEqual(catalogIds);expect(cat.catalog).toMatchObject({version:1,recurrence:['daily','weekdays','weekly','once'],clock:'12_or_24h',timezone:'iana',dst:{fold:'earlier',gap:'forward'}});
 expect(cat.catalog.capabilities.map(x=>[x.scopeKind,x.permission,x.limits])).toEqual([['cloud_read','read_only',{maxRecords:25,period:'last_day'}],['cloud_read','read_only',{maxRecords:25,period:'last_day'}],['cloud_read','read_only',{maxRecords:6,period:'today_in'}],['cloud_read','read_only',{maxRecords:6,period:'today_utc'}],['device','manual_review',{maxRecords:null,period:null}],['device','manual_review',{maxRecords:null,period:null}]]);
 expect(cat.catalog.capabilities.map(x=>x.requiredFields)).toEqual([common,[...common,'filter'],common,[...common,'topic'],[...common,'reminder_text'],[...common,'device_draft']]);expect(cat.catalog.capabilities.every(x=>x.availability==='advisory')).toBe(true);current=1;expect((await call('GET','/capabilities')).json()).toEqual(cat);current=0;
 expect(providerCalls).toBe(0);expect((await call('GET','/capabilities?token=not-a-token')).statusCode).toBe(401);
 // Test16 pre-grant persisted row and exact legacy create body, reconstructed
 // from 8eb035b's create() shape without any real account data or dispatch.
 const instructionOld='Check my job application emails every day at 20:00',oldPreview=previewSchedule(instructionOld,'UTC',new Date(time)),oldId=randomUUID(),oldRequest='test16-legacy',oldRow={_id:oldId,id:oldId,accountId:String(ids[0]),accountEmail:emails[0],clientRequestId:oldRequest,payloadHash:createHash('sha256').update(JSON.stringify([instructionOld,'UTC',oldPreview.nextRunAt])).digest('hex'),rev:0,title:oldPreview.title,instruction:instructionOld,timezone:'UTC',schedule:oldPreview.schedule,scope:oldPreview.scope,connectionId:'legacy-fixture-private',status:'active',nextRunAt:new Date(oldPreview.nextRunAt),activeRun:null,createdAt:new Date(time),updatedAt:new Date(time)};
 await db.collection('flow_scheduled_tasks').insertOne(oldRow);
 const oldBody={instruction:instructionOld,timezone:'UTC',expectedNextRunAt:oldPreview.nextRunAt,confirmed:true,clientRequestId:oldRequest};
 const refused=await call('POST','',oldBody);expect(refused.statusCode).toBe(409);expect(refused.json().code).toBe('TASK_PREVIEW_UPGRADE_REQUIRED');expect(await db.collection('flow_scheduled_tasks').findOne({_id:oldId})).toEqual(oldRow);
 expect((await call('POST','',{...oldBody,ownerId:'forged'})).statusCode).toBe(400);expect((await call('POST','/'+oldId+'/run-now',{clientRequestId:'old-run'})).json().code).toBe('TASK_REVIEW_REQUIRED');time=Date.parse(oldPreview.nextRunAt)+1000;expect(await store.reconcile()).toEqual([]);const held=await db.collection('flow_scheduled_tasks').findOne({_id:oldId});expect(held.status).toBe('paused');expect(held.grant).toBeUndefined();expect((await call('POST','/'+oldId+'/resume',{})).json().code).toBe('TASK_REVIEW_REQUIRED');expect(providerCalls).toBe(0);current=1;expect((await call('GET','/'+oldId+'/runs')).statusCode).toBe(404);current=0;
 // Keep old fixture row for the remainder; adjust new-row counts relative to it.
const invalid=await call('POST','/preview',{instruction:'Check Gmail every day at 20:00',timezone:'UTC'});expect(invalid.statusCode).toBe(400);expect(invalid.json()).toMatchObject({ok:false,code:'INVALID_SCHEDULE',clarification:{version:1,reason:'missing_filter',requiredFields:['filter']}});expect(await db.collection('flow_scheduled_previews').countDocuments()).toBe(0);expect(await db.collection('flow_scheduled_tasks').countDocuments()).toBe(1);for(const text of ['Every day at 20:00 check Gmail subject fixture and send mail','Every day at 20:00 do not check Gmail','Every day at 20:00 check Notion','Every day at 20:00 find news about Aadhaar 1234 5678 9012']){const denied=await call('POST','/preview',{instruction:text,timezone:'UTC'});expect(denied.statusCode,text).toBe(400);expect(denied.json().clarification).toBeTruthy();}expect(providerCalls).toBe(0);expect(await db.collection('flow_scheduled_previews').countDocuments()).toBe(0);
 const p=(await call('POST','/preview',{instruction:'Check my job application emails every day at 20:00',timezone:'UTC'})).json().preview;expect(p.id).toBeTruthy();const confirm={previewId:p.id,previewDigest:p.digest,confirmed:true,clientRequestId:'fixture-create'};
 current=1;expect((await call('POST','',confirm)).statusCode).toBe(409);current=0;expect((await call('POST','',{...confirm,previewDigest:'0'.repeat(64)})).statusCode).toBe(409);const made=await call('POST','',confirm);expect(made.statusCode).toBe(200);expect((await call('POST','',confirm)).json()).toEqual(made.json());expect(await db.collection('flow_scheduled_tasks').countDocuments()).toBe(2);
 const expired=(await call('POST','/preview',{instruction:'Remind me to review notes every day at 20:00',timezone:'UTC'})).json().preview;time+=6*60000;expect((await call('POST','',{previewId:expired.id,previewDigest:expired.digest,confirmed:true,clientRequestId:'expired'})).statusCode).toBe(409);expect(await db.collection('flow_scheduled_tasks').countDocuments()).toBe(2);
 const previewCount=await db.collection('flow_scheduled_previews').countDocuments();block=true;const stale=await call('POST','/preview',{instruction:'Check my job application emails every day at 20:00',timezone:'UTC'});expect(stale.statusCode).toBe(401);expect(await db.collection('flow_scheduled_previews').countDocuments()).toBe(previewCount);current=0;block=false;
 }finally{await app.close();if(db.databaseName===dbName)await db.dropDatabase();await client.close();}
 },15000);
});
