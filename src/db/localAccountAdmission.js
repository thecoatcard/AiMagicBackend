import { randomUUID } from 'node:crypto';
import {MongoClient} from 'mongodb';
import IORedis from 'ioredis';
import StandaloneConnectorExport from 'ioredis/built/connectors/StandaloneConnector.js';
const StandaloneConnector=StandaloneConnectorExport.default??StandaloneConnectorExport;
import { ACCOUNT_DOMAINS, admissionBinding, boundRequestKey, bindingDigest, samePrincipal, scopeHash, validLocalAdmissionPolicy } from '../gateway/accountAdmissionContract.js';
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const majority={writeConcern:{w:'majority'},timeoutMS:5000};
const read={readConcern:{level:'majority'},readPreference:'primary',timeoutMS:5000};
// A loopback host option alone is not proof: Sentinel/custom connectors can
// select a completely different network endpoint. Only the SDK's exact direct
// standalone connector is eligible, with the actual socket checked when open.
function directRedis(peer,port,{connected=false}={}){
 const options=peer?.options,connector=peer?.connector,stream=connector?.stream;
 if(!(peer instanceof IORedis)||typeof peer.eval!=='function'||!connector||Object.getPrototypeOf(connector)!==StandaloneConnector.prototype||connector.options!==options||connector.connect!==StandaloneConnector.prototype.connect||
    options?.sentinels!=null||options?.Connector!=null||options?.tls!=null||options?.path||options?.host!=='127.0.0.1'||options?.port!==port||
    !Number.isInteger(port)||port<1||port>65535||options?.password||options?.username||![0,4].includes(options?.family??0))return false;
 if(stream?.remoteAddress||stream?.remotePort!==undefined)return stream.remoteAddress==='127.0.0.1'&&stream.remotePort===port;
 // Windows loopback socket virtualization may omit peer metadata; the fixed
 // built-in net connector still receives only literal loopback/port. Require
 // an actual open, loopback-local Socket with no contradictory peer metadata.
 if(peer.status==='ready')return stream?.readyState==='open'&&stream.localAddress==='127.0.0.1'&&Number.isInteger(stream.localPort)&&stream.localPort>0;
 return !connected;
}
const READY_LUA=`if redis.call('EXISTS',KEYS[1])==1 then return redis.call('GET',KEYS[1])==ARGV[1] and 1 or 0 end redis.call('SET',KEYS[1],ARGV[1]);return 1`;
const RESERVE_LUA=`
if redis.call('GET',KEYS[1])~=ARGV[1] then return {0,'recovering',0} end
if redis.call('EXISTS',KEYS[6])==1 then return {0,'replayed',0} end
local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
local span=tonumber(ARGV[2])*1000; local bucket=math.floor(now/span);local ending=(bucket+1)*span
local leaseUntil=now+tonumber(ARGV[3])*1000; local units=tonumber(ARGV[4]); local rid=ARGV[5]
local function counts(k)
 local raw=redis.call('GET',k);if not raw then return 0,0 end
 local b,r,v=string.match(raw,'^(%d+),(%d+),(%d+)$');if not b then return nil,nil end
 if tonumber(b)~=bucket then return 0,0 end;return tonumber(r),tonumber(v)
end
local ar,at=counts(KEYS[2]);local dr,dt=counts(KEYS[3]);if not ar or not dr then return {0,'recovering',0} end
if ar+1>tonumber(ARGV[6]) then return {0,'account_requests',ending-now} end
if dr+1>tonumber(ARGV[7]) then return {0,'domain_requests',ending-now} end
if tonumber(ARGV[8])>0 and at+units>tonumber(ARGV[8]) then return {0,'account_tokens',ending-now} end
if tonumber(ARGV[9])>0 and dt+units>tonumber(ARGV[9]) then return {0,'domain_tokens',ending-now} end
redis.call('ZREMRANGEBYSCORE',KEYS[4],'-inf',now);redis.call('ZREMRANGEBYSCORE',KEYS[5],'-inf',now)
if redis.call('ZCARD',KEYS[4])>=tonumber(ARGV[10]) then return {0,'account_concurrent',1000} end
if redis.call('ZCARD',KEYS[5])>=tonumber(ARGV[11]) then return {0,'domain_concurrent',1000} end
redis.call('SET',KEYS[2],bucket..','..(ar+1)..','..(at+units),'PXAT',ending)
redis.call('SET',KEYS[3],bucket..','..(dr+1)..','..(dt+units),'PXAT',ending)
redis.call('ZADD',KEYS[4],leaseUntil,rid);redis.call('ZADD',KEYS[5],leaseUntil,rid)
for i=4,5 do local latest=redis.call('ZRANGE',KEYS[i],-1,-1,'WITHSCORES');redis.call('PEXPIREAT',KEYS[i],tonumber(latest[2]));end
redis.call('SET',KEYS[6],bucket..','..leaseUntil..','..units,'PXAT',math.max(ending,leaseUntil))
return {1,tostring(bucket),tostring(leaseUntil)}`;
const LIVE_LUA=`
if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
local t=redis.call('TIME');local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
local a=tonumber(redis.call('ZSCORE',KEYS[2],ARGV[2]));local b=tonumber(redis.call('ZSCORE',KEYS[3],ARGV[2]))
if a and b and a==b and a>now then return 1 end;return 0`;
const SETTLE_LUA=`
if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
local mark=redis.call('GET',KEYS[6]);if not mark then return 0 end
local b,e,u=string.match(mark,'^(%d+),(%d+),(%d+)$');if not b then return 0 end
local rid=ARGV[2];redis.call('ZREM',KEYS[4],rid);redis.call('ZREM',KEYS[5],rid)
if ARGV[3]=='1' then
 local function refund(k)
  local raw=redis.call('GET',k);if not raw then return end
  local bb,r,v=string.match(raw,'^(%d+),(%d+),(%d+)$');if bb~=b then return end
  redis.call('SET',k,bb..','..math.max(0,tonumber(r)-1)..','..math.max(0,tonumber(v)-tonumber(u)),'KEEPTTL')
 end
 refund(KEYS[2]);refund(KEYS[3]);
end
redis.call('DEL',KEYS[6]);return 1`;
const publicState=doc=>({state:doc.state,requestId:doc.binding.requestId,reservationId:doc.reservationId,reason:doc.reason??null,retryAfterMs:doc.retryAfterMs??null});

// Local synthetic opt-in only. No default singleton, production environment
// switch, native user API or implicit real-provider authorization exists.
export function createLocalAccountAdmission({db,redis,namespace,policies,authorizePrincipal,now=Date.now}={}){
 const client=db?.client,options=client?.options,redisOptions=redis?.options;
 if(typeof namespace!=='string'||!UUID.test(namespace)||!(client instanceof MongoClient)||options?.directConnection!==true||typeof options?.replicaSet!=='string'||!options.replicaSet||options.srvHost||options.credentials||options.hosts?.length!==1||options.hosts[0].host!=='127.0.0.1'||options.tls||
    !directRedis(redis,redisOptions?.port)||typeof db?.collection!=='function'||db.databaseName!=='flow_wave4_admission_'+namespace.replaceAll('-','')||
    typeof authorizePrincipal!=='function'||!policies||typeof policies!=='object')return null;
 const redisPort=redisOptions.port;
 const domains=Object.keys(policies);if(!domains.length||domains.some(d=>!ACCOUNT_DOMAINS.includes(d)||!validLocalAdmissionPolicy(policies[d],d)))return null;
 const snapshot=structuredClone(policies),base=snapshot[domains[0]],pin=scopeHash([1,namespace,snapshot]);
 if(domains.some(d=>scopeHash(snapshot[d].account)!==scopeHash(base.account)||snapshot[d].windowSeconds!==base.windowSeconds))return null;
 const records=db.collection('reservations'),meta=db.collection('admission_meta'),prefix='flow:w4:local:'+namespace+':',ready=prefix+'ready';
 let initialized=false;
 const keys=b=>{const account=prefix+'account:'+scopeHash(b.accountId),domain=account+':'+b.domain;return [ready,account+':counts',domain+':counts',account+':leases',domain+':leases',prefix+'reservation:'+boundRequestKey(b)];};
 async function initialize(){
  initialized=false;
  if(!directRedis(redis,redisPort))return false;
  const hello=await db.command({hello:1},{readPreference:'primary',timeoutMS:5000}).catch(()=>null);
  if(!hello||hello.setName!==options.replicaSet||hello.isWritablePrimary!==true||!Number.isFinite(hello.logicalSessionTimeoutMinutes)||!directRedis(redis,redisPort)||await redis.ping().catch(()=>null)!=='PONG'||!directRedis(redis,redisPort,{connected:true}))return false;
  const prior=await meta.findOne({_id:'namespace'},read);
  if(prior){initialized=prior.pin===pin&&await redis.get(ready)===pin;return initialized;}
  // Never recreate readiness for an existing or ambiguous durable journal.
  if(await records.countDocuments({},read)!==0)return false;
  try{await meta.insertOne({_id:'namespace',pin,createdAt:new Date(now())},majority);}catch{return false;}
  initialized=await redis.eval(READY_LUA,1,ready,pin)===1;return initialized;
 }
 async function current(p){try{return samePrincipal(p,await authorizePrincipal(p));}catch{return false;}}
 async function transition(doc,from,changes){
  const result=await records.updateOne({_id:doc._id,digest:doc.digest,state:from},{$set:{...changes,updatedAt:new Date(now())}},majority);
  return result.modifiedCount===1;
 }
 async function reserve(principal,input){
  const b=admissionBinding(principal,input),policy=snapshot[b?.domain];
  if(!initialized||!directRedis(redis,redisPort,{connected:true})||!b||!policy||!await current(principal)||await redis.get(ready)!==pin)return {state:'denied',reason:'unverified_or_unavailable'};
  const id=boundRequestKey(b),digest=bindingDigest(b),doc={_id:id,digest,binding:b,reservationId:randomUUID(),state:'preparing',policyPin:pin,createdAt:new Date(now()),updatedAt:new Date(now())};
  try{await records.insertOne(doc,majority);}catch(error){if(error?.code!==11000)return {state:'unknown'};const prior=await records.findOne({_id:id},read);return prior?.digest===digest?{...publicState(prior),state:'replayed',priorState:prior.state}:{state:'conflict'};}
  if(!await current(principal)){await transition(doc,'preparing',{state:'denied',reason:'principal_changed'});return {state:'denied',reason:'principal_changed'};}
  let decision;
  try{decision=await redis.eval(RESERVE_LUA,6,...keys(b),pin,policy.windowSeconds,policy.leaseSeconds,policy.units.tokens,doc.reservationId,policy.account.requests,policy.domain.requests,policy.account.tokens,policy.domain.tokens,policy.account.concurrency,policy.domain.concurrency);}
  catch{await transition(doc,'preparing',{state:'unknown',reason:'reservation_unconfirmed'}).catch(()=>{});return {state:'unknown'};}
  if(decision?.[0]!==1){const reason=String(decision?.[1]??'recovering'),retryAfterMs=Number(decision?.[2]??0);await transition(doc,'preparing',{state:reason==='replayed'?'unknown':'denied',reason,retryAfterMs});return {state:reason==='replayed'?'unknown':'denied',reason,retryAfterMs};}
  const leaseUntil=Number(decision[2]);if(!Number.isSafeInteger(leaseUntil)||!await transition(doc,'preparing',{state:'reserved',leaseUntil,bucket:Number(decision[1])}))return {state:'unknown'};
  return {...publicState({...doc,state:'reserved'}),leaseUntil};
 }
 async function lookup(principal,input,reservationId){const b=admissionBinding(principal,input);if(!initialized||!directRedis(redis,redisPort,{connected:true})||!b||typeof reservationId!=='string'||!UUID.test(reservationId)||!await current(principal))return null;return records.findOne({_id:boundRequestKey(b),digest:bindingDigest(b),reservationId,policyPin:pin},read);}
 async function beginDispatch(principal,input,reservationId){
  const doc=await lookup(principal,input,reservationId);if(doc?.state!=='reserved'||doc.leaseUntil<=now())return false;
  const k=keys(doc.binding);if(await redis.eval(LIVE_LUA,3,k[0],k[3],k[4],pin,reservationId)!==1)return false;
  if(!await transition(doc,'reserved',{state:'dispatching',dispatchAt:new Date(now())}))return false;
  // Fresh final authority and live lease immediately before trusted effect.
  const claimed=await records.findOne({_id:doc._id,digest:doc.digest,state:'dispatching',reservationId,policyPin:pin},read);
  if(!claimed||claimed.leaseUntil<=now()||await redis.eval(LIVE_LUA,3,k[0],k[3],k[4],pin,reservationId)!==1)return false;
  return await current(principal)&&claimed.leaseUntil>now();
 }
 async function settle(principal,input,reservationId,disposition){
  const doc=await lookup(principal,input,reservationId);if(!doc)return {state:'denied'};
  if(['confirmed','no_dispatch','unknown'].includes(doc.state))return publicState(doc);
  const next=disposition==='no_dispatch'&&doc.state==='reserved'?'no_dispatch':disposition==='confirmed'&&doc.state==='dispatching'?'confirmed':disposition==='unknown'&&['reserved','dispatching'].includes(doc.state)?'unknown':null;
  if(!next)return {state:'conflict'};
  if(!await transition(doc,doc.state,{state:next,settledAt:new Date(now())}))return {state:'unknown'};
  if(next!=='unknown')try{await redis.eval(SETTLE_LUA,6,...keys(doc.binding),pin,reservationId,next==='no_dispatch'&&snapshot[doc.binding.domain].refundKnownNoDispatch?'1':'0');}catch{/* Durable settlement prevents replay; lease ages out, never refund twice. */}
  return publicState({...doc,state:next});
 }
 return Object.freeze({initialize,reserve,beginDispatch,settle});
}
