import {MongoClient} from 'mongodb';
const read={readConcern:{level:'majority'},readPreference:'primary',maxTimeMS:3000};
const maxRows=10000;
const freeze=v=>{if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};
const spec=(id,collection,key,{unique=false,partial=null,ttl=null,additive=false,sparse=false}={})=>freeze({id,collection,key,unique,partial,ttl,additive,sparse});
// Existing Test16 index shapes plus the two additive Wave3/Wave4 index changes.
// This inventory is advisory and deliberately never invokes create/drop index.
export const compatibilityIndexes=Object.freeze([
 spec('admission_request','gateway_requests',{request_id:1},{unique:true}),
 spec('admission_idempotency','gateway_requests',{account_email:1,installation_id:1,product:1,operation:1,idempotency_key:1},{unique:true}),
 spec('admission_state','gateway_requests',{state:1,updated_at:1}),
 spec('admission_state_request','gateway_requests',{state:1,updated_at:1,request_id:1}),
 spec('admission_legacy_owner','gateway_requests',{account_email:1,installation_id:1,created_at:-1}),
 spec('admission_quota_retention','gateway_requests',{quota_retain_until:1},{partial:{quota_retain_until:{$exists:true}}}),
 spec('usage_legacy_product','gateway_usage_events',{account_email:1,product:1,occurred_at:-1,_id:-1}),
 spec('usage_legacy_account','gateway_usage_events',{account_email:1,occurred_at:-1}),
 spec('usage_product','gateway_usage_events',{product:1,occurred_at:-1,_id:-1}),
 spec('usage_credential','gateway_usage_events',{credential_id:1,occurred_at:-1}),
 spec('usage_api_key','gateway_usage_events',{api_key_id:1,occurred_at:-1},{partial:{api_key_id:{$exists:true}}}),
 spec('usage_time_retention','gateway_usage_events',{occurred_at:1,_id:1}),
 spec('usage_bound_owner','gateway_usage_events',{account_id:1,product:1,usage_scope_version:1,occurred_at:-1,_id:-1},{partial:{usage_scope_version:1},additive:true}),
 spec('installation_id','installations',{installation_id:1},{unique:true}),
 spec('installation_email_state','installations',{account_email:1,state:1}),
 spec('installation_email_product_state','installations',{account_email:1,product:1,state:1,created_at:-1}),
 spec('installation_revoke','installations',{revoked_at:1},{sparse:true}),
 spec('task_idempotency','flow_scheduled_tasks',{accountId:1,clientRequestId:1},{unique:true}),
 spec('task_due','flow_scheduled_tasks',{status:1,nextRunAt:1}),
 spec('task_active','flow_scheduled_tasks',{'activeRun.status':1,'activeRun.availableAt':1}),
 spec('task_device','flow_scheduled_tasks',{accountId:1,deviceInstallationId:1,status:1,'activeRun.status':1}),
 spec('run_history','flow_scheduled_runs',{accountId:1,taskId:1,createdAt:-1}),
 spec('run_unread','flow_scheduled_runs',{accountId:1,taskId:1,unread:1}),
 spec('device_expiry','flow_scheduled_devices',{expiresAt:1},{ttl:0}),
 spec('preview_expiry','flow_scheduled_previews',{expiresAt:1},{ttl:0,additive:true}),
]);
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
function local(db,namespace){const c=db?.client,o=c?.options;return uuid(namespace)&&db?.databaseName==='flow_wave6_release_'+namespace.replaceAll('-','')&&c instanceof MongoClient&&o?.directConnection===true&&typeof o.replicaSet==='string'&&Boolean(o.replicaSet)&&!o.srvHost&&!o.credentials&&!o.tls&&o.hosts?.length===1&&o.hosts[0].host==='127.0.0.1';}
const sorted=v=>Array.isArray(v)?v.map(sorted):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,sorted(v[k])])):v;
const equal=(a,b)=>JSON.stringify(sorted(a))===JSON.stringify(sorted(b));
const keyEqual=(a,b)=>JSON.stringify(Object.entries(a??{}))===JSON.stringify(Object.entries(b));
const defaultName=k=>Object.entries(k).map(([f,n])=>`${f}_${n}`).join('_');
function matches(i,s){return keyEqual(i.key,s.key)&&Boolean(i.unique)===s.unique&&Boolean(i.sparse)===s.sparse&&!i.hidden&&(!i.collation||i.collation.locale==='simple')&&equal(i.partialFilterExpression??null,s.partial)&&equal(i.expireAfterSeconds??null,s.ttl);}
async function duplicateExists(coll,s){const grouped=Object.fromEntries(Object.keys(s.key).map((k,i)=>['k'+i,{$ifNull:['$'+k,null]}]));return Boolean((await coll.aggregate([{$group:{_id:grouped,n:{$sum:1}}},{$match:{n:{$gt:1}}},{$limit:1},{$project:{_id:0,n:{$literal:1}}}],read).toArray()).length);}
const unavailable=()=>({status:'unavailable',indexes:[],legacyCoverage:'unavailable',migrationPerformed:false});
// No production registration, no arbitrary endpoint/driver discovery, and no
// database mutation. The synthetic namespace marker must already exist.
export async function inspectLocalReleaseCompatibility({db,namespace}={}){
 if(!local(db,namespace)||!['test','development'].includes(process.env.NODE_ENV))return unavailable();
 try{
  const hello=await db.command({hello:1},{readPreference:'primary',timeoutMS:3000});if(hello.setName!==db.client.options.replicaSet||hello.isWritablePrimary!==true||!Number.isFinite(hello.logicalSessionTimeoutMinutes))return unavailable();
  const marker=await db.collection('flow_release_preflight_fixture').findOne({_id:'fixture-v1',namespace,purpose:'synthetic-only'},read);if(!marker)return unavailable();
  const info=new Map();for(const name of new Set(compatibilityIndexes.map(x=>x.collection))){const exists=(await db.listCollections({name},{nameOnly:true,maxTimeMS:3000}).toArray()).length===1,coll=db.collection(name),indexes=exists?await coll.listIndexes(read).toArray():[],count=exists?await coll.countDocuments({},{...read,limit:maxRows+1}):0;if(count>maxRows)return unavailable();info.set(name,{exists,coll,indexes,count});}
  const indexes=[];for(const s of compatibilityIndexes){const c=info.get(s.collection),found=c.indexes.filter(i=>keyEqual(i.key,s.key)||i.name===defaultName(s.key));let status;
   if(found.some(i=>matches(i,s)))status=found.length===1?'present':'conflict';else if(found.length)status='conflict';else if(s.unique&&c.exists&&await duplicateExists(c.coll,s))status='duplicate-blocked';else status=s.additive?'additive-pending':'legacy-missing';indexes.push({id:s.id,status});}
  const conflicts=indexes.some(x=>['conflict','duplicate-blocked','legacy-missing'].includes(x.status)),pending=indexes.some(x=>x.status==='additive-pending');
  const usage=info.get('gateway_usage_events'),tasks=info.get('flow_scheduled_tasks'),installs=info.get('installations');
  const boundEvents=usage.exists?await usage.coll.countDocuments({usage_scope_version:1,account_id:{$regex:/^[a-f0-9]{24}$/},installation_id:{$type:'string'}},read):0;
  const oldTasks=tasks.exists?await tasks.coll.countDocuments({'grant.version':{$ne:1}},read):0;
  const boundInstallations=installs.exists?await installs.coll.countDocuments({account_id:{$regex:/^[a-f0-9]{24}$/}},read):0;
  return {status:conflicts?'blocked':pending?'additive-pending':'compatible-index-shapes',indexes,legacyCoverage:'unbound-history-unavailable',counts:{boundEvents,unboundEvents:usage.count-boundEvents,legacyTasksWithoutVersionedGrant:oldTasks,unboundInstallations:installs.count-boundInstallations},migrationPerformed:false};
 }catch{return unavailable();}
}
