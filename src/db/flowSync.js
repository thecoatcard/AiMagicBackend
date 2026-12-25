import {MongoClient,ObjectId} from 'mongodb';
import {SYNC_LIMITS,validateScope,validateMember,validateNote,validateControl,validatePair,validateRequest,validGenesis,wireHash,verifyWireSignature,canonicalB64,uuid,hex,uint,same,deviceFingerprint,genesisDigest,eventDigest,nextHead} from '../sync/flowSyncWire.js';
const majority={writeConcern:{w:'majority'},readPreference:'primary',readConcern:{level:'snapshot'},maxCommitTimeMS:5000};
const error=(code,status=409)=>Object.assign(new Error(code),{syncCode:code,status});
const ensure=(condition,code='SYNC_CONFLICT',status=409)=>{if(!condition)throw error(code,status);};
const key=s=>wireHash('genesis',s);
const scoped=(vaultId,id)=>`${vaultId}:${id}`;
const bytes=x=>Buffer.byteLength(JSON.stringify(x),'utf8');
const eq=(a,b)=>same(a,b);
const epochTuple=v=>[v.consentEpoch,v.membershipEpoch,v.keyEpoch];
const knownEpoch=(v,epochs)=>v.knownEpochs.some(e=>eq(e,epochs));
const currentHead=(v,seq,digest)=>v.headSeq===seq&&v.headDigest===digest;
const sortedMembers=members=>[...members].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
const nativeValid=(p,s,install)=>p?.valid===true&&p.verifiedAccountId===s[1]&&p.accountId===s[1]&&p.product==='flow'&&p.installationId===install&&typeof p.email==='string';
const localDatabase=(db,namespace)=>{const c=db?.client,o=c?.options;return typeof namespace==='string'&&uuid(namespace)&&db?.databaseName==='flow_wave5_sync_'+namespace.replaceAll('-','')&&c instanceof MongoClient&&o.directConnection===true&&typeof o.replicaSet==='string'&&Boolean(o.replicaSet)&&!o.srvHost&&!o.credentials&&!o.tls&&o.hosts?.length===1&&o.hosts[0].host==='127.0.0.1';};

// Explicit synthetic local fixture capability. Not registered by the production
// server; its local topology and isolated namespace must be proven before writes.
export function createLocalFlowSyncStore({db,namespace,issuer,now=Date.now}={}){
 if(!localDatabase(db,namespace)||typeof issuer!=='string'||!issuer.endsWith('.invalid')||!validateScope([issuer,'0'.repeat(24),'flow','00000000-0000-4000-8000-000000000000','note']))return null;
 const names=['flow_sync_vaults','flow_sync_records','flow_sync_events','flow_sync_receipts','flow_sync_nonces','flow_sync_pairs','flow_sync_cipher_nonces'];
 const [vaults,records,events,receipts,nonces,pairs,cipherNonces]=names.map(n=>db.collection(n));
 let ready=false;const inFlight=new Map();
 async function initialize(){
  ready=false;if(!localDatabase(db,namespace))return false;
  const hello=await db.command({hello:1},{readPreference:'primary',timeoutMS:5000}).catch(()=>null);
  if(!hello||hello.setName!==db.client.options.replicaSet||hello.isWritablePrimary!==true||!Number.isFinite(hello.logicalSessionTimeoutMinutes))return false;
  await Promise.all([vaults.createIndex({accountId:1},{unique:true}),events.createIndex({vaultId:1,seq:1},{unique:true}),nonces.createIndex({expiresAt:1},{expireAfterSeconds:0}),pairs.createIndex({expiresAt:1},{expireAfterSeconds:0}),records.createIndex({vaultId:1}),receipts.createIndex({vaultId:1}),pairs.createIndex({vaultId:1,state:1})]);
  ready=true;return true;
 }
 async function tx(fn){ensure(ready&&localDatabase(db,namespace),'SYNC_UNAVAILABLE',503);const session=db.client.startSession();try{return await session.withTransaction(()=>fn(session),majority);}finally{await session.endSession();}}
 async function installationActive(accountId,installationId,session){return Boolean(await db.collection('installations').findOne({account_id:accountId,installation_id:installationId,product:'flow',state:'active',revoked_at:null},{session,projection:{_id:1}}));}
 async function lockInstall(accountId,installationId,session){const result=await db.collection('installations').updateOne({account_id:accountId,installation_id:installationId,product:'flow',state:'active',revoked_at:null},{$inc:{flow_sync_guard_rev:1}},{session});ensure(result.modifiedCount===1,'SYNC_IDENTITY_REQUIRED',401);}
 async function lockPrincipal(p,s,installationId,session){ensure(s[0]===issuer&&nativeValid(p,s,installationId),'SYNC_IDENTITY_REQUIRED',401);const account=await db.collection('users').updateOne({_id:new ObjectId(s[1]),email:p.email,status:'active',deleted_at:null},{$inc:{flow_sync_guard_rev:1}},{session});ensure(account.modifiedCount===1,'SYNC_IDENTITY_REQUIRED',401);await lockInstall(s[1],installationId,session);}
 async function currentVault(s,session){const v=await vaults.findOne({_id:key(s)},{session});ensure(v&&eq(v.scope,s),'SYNC_UNAVAILABLE',404);return v;}
 async function rotationRequired(v,session){for(const m of v.members)if(!await installationActive(v.scope[1],m[1],session))return true;return false;}
 function memberFor(v,r){return v.members.find(m=>m[0]===r[5]&&m[1]===r[4]);}
 function assertExpiry(r){const t=now();ensure(r[10]>t&&r[10]<=t+SYNC_LIMITS.requestTtlMs,'SYNC_EXPIRED',401);}
 function headerFor(v,r){return eq(r[3],v.scope)&&eq(r.slice(6,9),epochTuple(v));}
 function status(v,rotation){return [1,v.scope,...epochTuple(v),v.headSeq,v.headDigest,v.enabled,rotation];}
 function pairMember(p,m,epoch){return eq(p[1],m.scope)&&eq(p.slice(5,8),epochTuple(m))&&currentHead(m,p[8],p[9])&&p[10]>epoch&&p[10]<=epoch+SYNC_LIMITS.pairTtlMs;}
 function wrapMatches(w,v,epochs,m){return eq(w[1],v.scope)&&eq(w.slice(2,5),epochs)&&w[5]===m[0]&&w[6]===deviceFingerprint(m);}
 async function lockRequest(p,req,session){
  const [r,sig,body]=req;assertExpiry(r);await lockPrincipal(p,r[3],r[4],session);const v=await currentVault(r[3],session);
  let member=memberFor(v,r),challenge=null;
  if(v.enabled&&!member&&r[2].endsWith('/pair/prove')&&Array.isArray(body)&&body.length===3&&validatePair(body[0])){challenge=await pairs.findOne({_id:scoped(v._id,body[0][2]),vaultId:v._id,state:'started'},{session});if(challenge&&eq(challenge.pair,body[0])&&challenge.pair[4][0]===r[5]&&challenge.pair[4][1]===r[4])member=challenge.pair[4];}
  ensure(member&&verifyWireSignature('request',r,sig,member[2]),'SYNC_DEVICE_REQUIRED',403);
  if(!v.enabled){ensure(r[2].endsWith('/receipt')&&Array.isArray(body)&&body.length===2&&uuid(body[0])&&hex(body[1]),'SYNC_DISABLED',403);const receipt=await exactReceipt(v,body[0],body[1],member,session);ensure(receipt?.[8]==='withdraw'&&knownEpoch(v,r.slice(6,9)),'SYNC_DISABLED',403);}
  else if(r[2].endsWith('/status'))ensure(knownEpoch(v,r.slice(6,9)),'SYNC_EPOCH_CHANGED',409);
  else ensure(headerFor(v,r),'SYNC_EPOCH_CHANGED',409);
  return {v,member,challenge};
 }
 // Reserve a separate bounded nonce allowance only for a current member's
 // signed, exact safety operation or exact already-committed safety receipt.
 // A malformed body/ordinary status cannot consume this reserve.
 async function safetyKind(v,m,r,body,session){
  const path=r[2];const safetyReceipt=async(op,digest)=>{const prior=await receipts.findOne({_id:scoped(v._id,op),bodyDigest:digest,actorDevice:m[0],actorInstall:m[1]},{session,projection:{receipt:1}});return Boolean(prior&&['delete','revoke','withdraw'].includes(prior.receipt[8]));};
  if(path.endsWith('/receipt')&&Array.isArray(body)&&body.length===2&&uuid(body[0])&&hex(body[1]))return safetyReceipt(body[0],body[1]);
  if(path.endsWith('/push')&&validateNote(body)&&body[0][9]==='delete'){
   const h=body[0];if(await safetyReceipt(h[7],wireHash('request-body',body)))return true;if(!eq(h[1],v.scope)||h[2]!==m[1]||h[3]!==m[0]||!eq(h.slice(4,7),epochTuple(v))||!verifyWireSignature('note-op',body.slice(0,4),body[4],m[2]))return false;
   const old=await records.findOne({_id:scoped(v._id,h[8])},{session});return Boolean(old&&!old.tombstone&&h[10]===old.revision&&h[11]===old.digest&&currentHead(v,h[12],h[13]));
  }
  if(path.endsWith('/control')&&validateControl(body)&&['revoke','withdraw'].includes(body[0][8])){
   const c=body[0];if(await safetyReceipt(c[7],wireHash('request-body',body)))return true;if(!eq(c[1],v.scope)||c[2]!==m[1]||c[3]!==m[0]||!eq(c.slice(4,7),epochTuple(v))||!currentHead(v,c[9],c[10])||!verifyWireSignature('membership',c,body[1],m[2]))return false;
   const target=c[14],next=c.slice(11,14),members=c[16],wraps=c[17];if(c[15]!==null||c[18]!==null)return false;
   if(c[8]==='withdraw')return target===m[0]&&eq(members,v.members)&&eq(next,[v.consentEpoch+1,v.membershipEpoch,v.keyEpoch])&&wraps.length===0;
   const survivors=v.members.filter(x=>x[0]!==target);return target!==m[0]&&survivors.length===v.members.length-1&&survivors.length>0&&eq(members,survivors)&&eq(next,[v.consentEpoch,v.membershipEpoch+1,v.keyEpoch+1])&&wraps.length===survivors.length&&wraps.every((w,i)=>wrapMatches(w,v,next,survivors[i]))&&new Set(wraps.map(w=>w[7])).size===wraps.length;
  }
  return false;
 }
 async function reserveNonce(p,req){return tx(async session=>{const {v,member}=await lockRequest(p,req,session);const r=req[0],id=scoped(v._id,`${r[5]}:${r[9]}`),safety=await safetyKind(v,member,r,req[2],session),kind=safety?'safety':'ordinary',limit=safety?SYNC_LIMITS.maxSafetyRequests:SYNC_LIMITS.maxRequests;ensure(await nonces.countDocuments({vaultId:v._id,kind:safety?'safety':{$ne:'safety'},expiresAt:{$gt:new Date(now())}},{session})<limit,'SYNC_LIMIT',429);try{await nonces.insertOne({_id:id,vaultId:v._id,kind,requestDigest:r[11],expiresAt:new Date(now()+SYNC_LIMITS.requestTtlMs+1000),state:'reserved'},{session});}catch(e){if(e.code===11000)throw error('SYNC_REPLAY');throw e;}assertExpiry(r);return true;});}
 async function spendNonce(v,r,session){const x=await nonces.updateOne({_id:scoped(v._id,`${r[5]}:${r[9]}`),requestDigest:r[11],state:'reserved',expiresAt:{$gt:new Date(now())}},{$set:{state:'spent'}},{session});ensure(x.modifiedCount===1,'SYNC_REPLAY');}
 async function exactReceipt(v,op,digest,actor,session){const prior=await receipts.findOne({_id:scoped(v._id,op)},{session});if(!prior)return null;ensure(prior.bodyDigest===digest&&prior.actorDevice===actor[0]&&prior.actorInstall===actor[1],'SYNC_CONFLICT');return prior.receipt;}
 async function writeEvent(v,actor,event,op,kind,recordRevision,recordDigest,updates,session){
  const seq=v.headSeq+1,head=nextHead(v.headDigest,seq,event),bodyDigest=wireHash('request-body',event),receipt=[1,v.scope,op,bodyDigest,seq,head,recordRevision,recordDigest,kind];
  await events.insertOne({_id:scoped(v._id,seq),vaultId:v._id,seq,headDigest:head,kind,event,receipt,bytes:bytes(event)},{session});
  await receipts.insertOne({_id:scoped(v._id,op),vaultId:v._id,bodyDigest,actorDevice:actor[0],actorInstall:actor[1],receipt},{session});
  const result=await vaults.updateOne({_id:v._id,headSeq:v.headSeq,headDigest:v.headDigest,consentEpoch:v.consentEpoch,membershipEpoch:v.membershipEpoch,keyEpoch:v.keyEpoch,enabled:true},{$set:{...updates,headSeq:seq,headDigest:head}},{session});ensure(result.modifiedCount===1);return receipt;
 }
 async function note(v,m,e,session){
  ensure(validateNote(e),'SYNC_INVALID',400);const h=e[0],op=h[7],digest=wireHash('request-body',e),prior=await exactReceipt(v,op,digest,m,session);if(prior)return prior;
  ensure(eq(h[1],v.scope)&&h[2]===m[1]&&h[3]===m[0]&&eq(h.slice(4,7),epochTuple(v))&&verifyWireSignature('note-op',e.slice(0,4),e[4],m[2]),'SYNC_INVALID',400);
  ensure(currentHead(v,h[12],h[13]));ensure(!await rotationRequired(v,session),'SYNC_ROTATION_REQUIRED');for(const current of v.members)await lockInstall(v.scope[1],current[1],session);
  const rid=scoped(v._id,h[8]),old=await records.findOne({_id:rid},{session});ensure(!old?.tombstone&&h[10]===(old?.revision??0)&&h[11]===(old?.digest??null));
  if(h[9]==='delete')ensure(Boolean(old));
  const del=h[9]==='delete',rev=h[10]+1,recordDigest=eventDigest(e),length=bytes(e),updates=del?{tombstoneCount:v.tombstoneCount+1}:{noteCount:v.noteCount+1,noteBytes:v.noteBytes+length};
  ensure(del?updates.tombstoneCount<=SYNC_LIMITS.maxTombstones:updates.noteCount<=SYNC_LIMITS.maxNotes&&updates.noteBytes<=SYNC_LIMITS.maxNoteBytes,'SYNC_LIMIT',429);
  try{await cipherNonces.insertOne({_id:scoped(v._id,`${v.keyEpoch}:${e[1]}`),vaultId:v._id},{session});}catch(err){if(err.code===11000)throw error('SYNC_NONCE_REUSE');throw err;}
  const data={_id:rid,vaultId:v._id,recordId:h[8],revision:rev,digest:recordDigest,tombstone:del};
  if(old){const changed=await records.replaceOne({_id:rid,revision:old.revision,digest:old.digest,tombstone:false},data,{session});ensure(changed.modifiedCount===1);}else await records.insertOne(data,{session});
  return writeEvent(v,m,e,op,h[9],rev,recordDigest,updates,session);
 }
 async function control(v,m,ce,session,{challengeId=null}={}){
  ensure(validateControl(ce),'SYNC_INVALID',400);const c=ce[0],op=c[7],digest=wireHash('request-body',ce),prior=await exactReceipt(v,op,digest,m,session);if(prior)return prior;
  ensure(eq(c[1],v.scope)&&c[2]===m[1]&&c[3]===m[0]&&eq(c.slice(4,7),epochTuple(v))&&currentHead(v,c[9],c[10])&&verifyWireSignature('membership',c,ce[1],m[2]),'SYNC_INVALID',400);
  const kind=c[8],next=c.slice(11,14),target=c[14],members=c[16],wraps=c[17];ensure(v.controlCount<SYNC_LIMITS.maxControls,'SYNC_LIMIT',429);
  const wrappers=(expected)=>wraps.length===expected.length&&wraps.every((w,i)=>wrapMatches(w,v,next,expected[i]))&&new Set(wraps.map(w=>w[7])).size===wraps.length;
  let challenge=null;
  if(kind==='enroll'){
   ensure(challengeId&&c[15]===challengeId&&hex(c[18])&&!await rotationRequired(v,session));challenge=await pairs.findOne({_id:scoped(v._id,challengeId),state:'confirmed'},{session});
   ensure(challenge&&challenge.expiresAt>new Date(now())&&eq(challenge.pair[3],m)&&challenge.pair[4][0]===target&&challenge.pairProofDigest===c[18]&&pairMember(challenge.pair,v,now()));
   const newMember=challenge.pair[4];ensure(v.noteCount===0&&v.tombstoneCount===0&&v.keyEpoch===1&&!v.revokedDevices.includes(target)&&!v.revokedInstalls.includes(newMember[1])&&!v.members.some(x=>x[0]===target||x[1]===newMember[1])&&members.length<=SYNC_LIMITS.maxMembers&&eq(members,sortedMembers([...v.members,newMember]))&&eq(next,[v.consentEpoch,v.membershipEpoch+1,v.keyEpoch])&&wrappers([newMember]));for(const active of members)await lockInstall(v.scope[1],active[1],session);
  }else if(kind==='revoke'){
   const survivors=v.members.filter(x=>x[0]!==target);ensure(target!==m[0]&&survivors.length===v.members.length-1&&survivors.length>0&&eq(members,survivors)&&eq(next,[v.consentEpoch,v.membershipEpoch+1,v.keyEpoch+1])&&c[15]===null&&c[18]===null&&wrappers(survivors));
   for(const survivor of survivors)await lockInstall(v.scope[1],survivor[1],session);
  }else {ensure(target===m[0]&&eq(members,v.members)&&eq(next,[v.consentEpoch+1,v.membershipEpoch,v.keyEpoch])&&c[15]===null&&c[18]===null&&wraps.length===0);}
  const updates={knownEpochs:[...v.knownEpochs,next],revokedDevices:kind==='revoke'?[...v.revokedDevices,target]:v.revokedDevices,revokedInstalls:kind==='revoke'?[...v.revokedInstalls,v.members.find(x=>x[0]===target)[1]]:v.revokedInstalls,consentEpoch:next[0],membershipEpoch:next[1],keyEpoch:next[2],members,controlCount:v.controlCount+1,enabled:kind!=='withdraw'};
  if(challenge){const removed=await pairs.deleteOne({_id:challenge._id,state:'confirmed'},{session});ensure(removed.deletedCount===1);}
  return writeEvent(v,m,ce,op,kind,0,eventDigest(ce),updates,session);
 }
 async function startPair(v,m,p,session){ensure(validatePair(p)&&pairMember(p,v,now())&&eq(p[3],m)&&!await rotationRequired(v,session),'SYNC_INVALID',400);const target=p[4];ensure(v.noteCount===0&&v.tombstoneCount===0&&v.keyEpoch===1&&!v.revokedDevices.includes(target[0])&&!v.revokedInstalls.includes(target[1])&&v.members.length<SYNC_LIMITS.maxMembers&&!v.members.some(x=>x[0]===target[0]||x[1]===target[1]||x[2]===target[2]||x[3]===target[3])&&wrapMatches(p[12],v,epochTuple(v),target));await lockInstall(v.scope[1],target[1],session);ensure(await pairs.countDocuments({vaultId:v._id,expiresAt:{$gt:new Date(now())}},{session})<SYNC_LIMITS.maxMembers,'SYNC_LIMIT',429);await pairs.insertOne({_id:scoped(v._id,p[2]),vaultId:v._id,state:'started',pair:p,expiresAt:new Date(p[10])},{session});return [1,p[2],'started'];}
 async function prove(v,m,body,session){ensure(Array.isArray(body)&&body.length===3&&validatePair(body[0])&&canonicalB64(body[1],32)&&canonicalB64(body[2],64),'SYNC_INVALID',400);const[p,secret,sig]=body;ensure(!await rotationRequired(v,session)&&pairMember(p,v,now())&&eq(p[4],m)&&wireHash('pair-secret',[p[2],secret])===p[11]&&verifyWireSignature('pair-proof',[p,secret],sig,m[2]),'SYNC_INVALID',400);await lockInstall(v.scope[1],p[3][1],session);const changed=await pairs.updateOne({_id:scoped(v._id,p[2]),state:'started',pair:p,expiresAt:{$gt:new Date(now())}},{$set:{state:'proved',proofTranscriptDigest:wireHash('pair-proof',[p,secret]),proofSig:sig}},{session});ensure(changed.modifiedCount===1);return[1,p[2],'proved'];}
 async function confirm(v,m,body,session){ensure(Array.isArray(body)&&body.length===2&&validatePair(body[0])&&canonicalB64(body[1],64),'SYNC_INVALID',400);const[p,sig]=body;ensure(!await rotationRequired(v,session)&&pairMember(p,v,now())&&eq(p[3],m)&&verifyWireSignature('pair-approve',p,sig,m[2]),'SYNC_INVALID',400);await lockInstall(v.scope[1],p[4][1],session);const item=await pairs.findOne({_id:scoped(v._id,p[2]),state:'proved',pair:p,expiresAt:{$gt:new Date(now())}},{session});ensure(item);const proofDigest=wireHash('pair-proof-record',[p,item.proofTranscriptDigest,item.proofSig,sig]);const changed=await pairs.updateOne({_id:item._id,state:'proved'},{$set:{state:'confirmed',pairProofDigest:proofDigest},$unset:{proofTranscriptDigest:'',proofSig:''}},{session});ensure(changed.modifiedCount===1);return[1,p[2],'confirmed',proofDigest];}
 async function pull(v,body,session){ensure(Array.isArray(body)&&body.length===3&&uint(body[0])&&hex(body[1])&&uint(body[2])&&body[2]>0&&body[2]<=SYNC_LIMITS.batchCount,'SYNC_INVALID',400);const[from,head,limit]=body;ensure(from<=v.headSeq);const prior=from===0?v.genesisHead:(await events.findOne({vaultId:v._id,seq:from},{session,projection:{headDigest:1}}))?.headDigest;ensure(prior===head,'SYNC_CURSOR_CONFLICT');const found=await events.find({vaultId:v._id,seq:{$gt:from,$lte:v.headSeq}},{session}).sort({seq:1}).limit(limit).toArray();const page=[];let nextSeq=from,nextDigest=head;for(const e of found){ensure(e.seq===nextSeq+1,'SYNC_UNAVAILABLE',503);const entry=[e.seq,e.headDigest,e.kind,e.event,e.receipt];const candidate=[1,v.scope,from,head,[...page,entry],e.seq,e.headDigest,e.seq<v.headSeq];if(bytes(candidate)>SYNC_LIMITS.pageBytes)break;page.push(entry);nextSeq=e.seq;nextDigest=e.headDigest;}ensure(page.length||from===v.headSeq,'SYNC_LIMIT',429);return[1,v.scope,from,head,page,nextSeq,nextDigest,nextSeq<v.headSeq];}
 async function execute(p,req){
  ensure(validateRequest(req),'SYNC_INVALID',400);const [r,,body]=req;ensure(nativeValid(p,r[3],r[4])&&r[3][0]===issuer,'SYNC_IDENTITY_REQUIRED',401);const account=r[3][1],count=inFlight.get(account)??0;ensure(count<2,'SYNC_LIMIT',429);inFlight.set(account,count+1);try{await reserveNonce(p,req);
  return await tx(async session=>{const {v,member}=await lockRequest(p,req,session);await spendNonce(v,r,session);let result;
   switch(r[2]){
    case '/v1/sync-fixture/status':ensure(Array.isArray(body)&&body.length===0,'SYNC_INVALID',400);result=status(v,await rotationRequired(v,session));break;
    case '/v1/sync-fixture/push':result=await note(v,member,body,session);break;
    case '/v1/sync-fixture/pull':result=await pull(v,body,session);break;
    case '/v1/sync-fixture/receipt':ensure(Array.isArray(body)&&body.length===2&&uuid(body[0])&&hex(body[1]),'SYNC_INVALID',400);result=await exactReceipt(v,body[0],body[1],member,session)??'UNKNOWN';break;
    case '/v1/sync-fixture/control':ensure(validateControl(body)&&body[0][8]!=='enroll','SYNC_INVALID',400);result=await control(v,member,body,session);break;
    case '/v1/sync-fixture/pair/start':result=await startPair(v,member,body,session);break;
    case '/v1/sync-fixture/pair/prove':result=await prove(v,member,body,session);break;
    case '/v1/sync-fixture/pair/confirm':result=await confirm(v,member,body,session);break;
    case '/v1/sync-fixture/pair/finish':ensure(Array.isArray(body)&&body.length===2&&uuid(body[0])&&validateControl(body[1])&&body[1][0][8]==='enroll','SYNC_INVALID',400);result=await control(v,member,body[1],session,{challengeId:body[0]});break;
    default:throw error('SYNC_INVALID',400);
   }
   assertExpiry(r);return result;});}finally{const remaining=(inFlight.get(account)??1)-1;if(remaining)inFlight.set(account,remaining);else inFlight.delete(account);}
 }
 // Fixture-only genesis: server has no data key. Signed/pinned genesis is
 // injected locally by the harness, never created by an HTTP bearer request.
 async function seedGenesis(principal,g,signature){
  ensure(validGenesis(g)&&g[1][0]===issuer&&verifyWireSignature('genesis',g,signature,g[2][2]),'SYNC_INVALID',400);
  return tx(async session=>{const s=g[1],m=g[2];await lockPrincipal(principal,s,m[1],session);const id=key(s),head=genesisDigest(g);await vaults.insertOne({_id:id,scope:s,accountId:s[1],genesisHead:head,consentEpoch:1,membershipEpoch:1,keyEpoch:1,headSeq:0,headDigest:head,members:[m],knownEpochs:[[1,1,1]],revokedDevices:[],revokedInstalls:[],enabled:true,noteCount:0,noteBytes:0,tombstoneCount:0,controlCount:0},{session});return [g,signature,head];});
 }
 async function canPublish(p,req,result){try{return await tx(async session=>{const r=req[0];assertExpiry(r);await lockPrincipal(p,r[3],r[4],session);const v=await currentVault(r[3],session);const member=memberFor(v,r);if(member&&v.enabled){if(r[2].endsWith('/status'))return knownEpoch(v,r.slice(6,9));if(r[2].endsWith('/control')||r[2].endsWith('/pair/finish'))return Array.isArray(result)&&result[4]===v.headSeq&&result[5]===v.headDigest;return headerFor(v,r);}
   // A successful consent withdrawal may return only its exact own receipt;
   // a proved nonmember may return only its exact challenge status.
   if(member&&!v.enabled&&Array.isArray(result)&&result[8]==='withdraw'){if(r[2].endsWith('/control'))return result[7]===eventDigest(req[2]);if(r[2].endsWith('/receipt'))return Boolean(await exactReceipt(v,req[2][0],req[2][1],member,session));}
   if(v.enabled&&!member&&r[2].endsWith('/pair/prove')&&Array.isArray(result)&&result.length===3&&result[2]==='proved'){const item=await pairs.findOne({_id:scoped(v._id,result[1]),state:'proved',expiresAt:{$gt:new Date(now())}},{session});return Boolean(item&&item.pair[4][0]===r[5]&&item.pair[4][1]===r[4]&&pairMember(item.pair,v,now())&&!await rotationRequired(v,session));}
   return false;});}catch{return false;}}
 // Synthetic retirement transaction hook, never an HTTP/model operation. The
 // host must already have removed the immutable account and revoked its installs
 // in the exact same session. Marker is durable before any later scoped purge.
 async function retireInSession(accountId,session){
  ensure(ready&&localDatabase(db,namespace)&&typeof accountId==='string'&&/^[a-f0-9]{24}$/.test(accountId)&&session?.client===db.client&&session.inTransaction(),'SYNC_UNAVAILABLE',503);
  ensure(!await db.collection('users').findOne({_id:new ObjectId(accountId)},{session})&&!await db.collection('installations').findOne({account_id:accountId,state:'active',revoked_at:null},{session}),'SYNC_RETIREMENT_UNVERIFIED');
  const v=await vaults.findOne({accountId},{session});if(!v||v.retiredAt)return false;
  const changed=await vaults.updateOne({_id:v._id,accountId,headSeq:v.headSeq,consentEpoch:v.consentEpoch},{$set:{enabled:false,retiredAt:new Date(now()),members:[]},$inc:{consentEpoch:1}},{session});ensure(changed.modifiedCount===1);return true;
 }
 async function purgeRetiredFixture(accountId){return tx(async session=>{ensure(typeof accountId==='string'&&/^[a-f0-9]{24}$/.test(accountId),'SYNC_INVALID',400);const v=await vaults.findOne({accountId,enabled:false,retiredAt:{$type:'date'}},{session});ensure(v&&!await db.collection('users').findOne({_id:new ObjectId(accountId)},{session}),'SYNC_RETIREMENT_UNVERIFIED');for(const collection of [records,events,receipts,nonces,pairs,cipherNonces])await collection.deleteMany({vaultId:v._id},{session});await vaults.updateOne({_id:v._id,accountId,enabled:false},{$set:{purgedAt:new Date(now())}},{session});return true;});}
 return Object.freeze({initialize,seedGenesis,execute,canPublish,retireInSession,purgeRetiredFixture});
}
