import {createHash,createHmac,randomBytes,randomUUID,createCipheriv,createDecipheriv,createPublicKey,verify} from 'node:crypto';
import {types} from 'node:util';
import {validConnectionPrincipal,exactCallbackOrigin} from './composioConnectionAttempts.js';
import {assertPrivateSession,resolveVerifiedConnection,hasMutationConnectionProof} from './composioConnectionProof.js';

const TTL=600_000, CALLBACK_TTL=120_000, SLOTS=64;
const ID=/^[A-Za-z0-9_-]{1,160}$/, TOOLKIT=/^[a-z][a-z0-9_-]{0,79}$/, HASH=/^[0-9a-f]{64}$/, UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const READ={readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000};
const WRITE={writeConcern:{w:'majority'},timeoutMS:5000};
const token=()=>randomBytes(32).toString('base64url');
const tokenValid=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{43}$/.test(v)&&Buffer.from(v,'base64url').toString('base64url')===v;
const principalKeys=['owner','accountId','installationId','sessionEpoch','product'];
const sha=v=>createHash('sha256').update(v).digest('hex');
const keyHash=k=>sha(k.export({format:'der',type:'spki'}));
const deny=()=>({state:'unavailable'});
const unknown=()=>({state:'unknown'});
const safeId=v=>typeof v==='string'&&ID.test(v);
const safeHash=v=>typeof v==='string'&&HASH.test(v),safeToolkit=v=>typeof v==='string'&&TOOLKIT.test(v),safeUuid=v=>typeof v==='string'&&UUID.test(v);
const exact=(v,keys)=>{
 if(!v||typeof v!=='object'||types.isProxy(v)||![Object.prototype,null].includes(Object.getPrototypeOf(v)))return false;
 const d=Object.getOwnPropertyDescriptors(v);return Reflect.ownKeys(d).length===keys.length&&keys.every(k=>Object.hasOwn(d,k)&&Object.hasOwn(d[k],'value'));
};
const validPrincipal=v=>exact(v,principalKeys)&&validConnectionPrincipal(v);
const samePrincipal=(a,b)=>validPrincipal(a)&&validPrincipal(b)&&principalKeys.every(k=>a[k]===b[k]);
const validWindow=(issued,expires,now,max)=>Number.isSafeInteger(issued)&&Number.isSafeInteger(expires)&&issued<=now&&now<expires&&expires-issued<=max;
const profilePinKeys=['tool','version','inputSchemaSha256','outputSchemaSha256'];
const profileKeys=[...profilePinKeys,'projectionSha256'];
const pinKeys=['toolkit','authConfigId','policyDigest','profile'];
const profileTuple=p=>p===null?null:[p.tool,p.version,p.inputSchemaSha256,p.outputSchemaSha256,...(Object.hasOwn(p,'projectionSha256')?[p.projectionSha256]:[])];
const validProfilePin=(p,toolkit)=>p===null||exact(p,profilePinKeys)&&p.tool===toolkit.toUpperCase()+'_FIXTURE_PROFILE'&&p.version==='fixture-v1'&&safeHash(p.inputSchemaSha256)&&safeHash(p.outputSchemaSha256);
const sameProfile=(a,b)=>a===null&&b===null||exact(a,profileKeys)&&exact(b,profileKeys)&&profileKeys.every(k=>a[k]===b[k])&&safeHash(a.projectionSha256);
function schemaHash(value){
 let nodes=0;
 function copy(x,depth){
  if(++nodes>256||depth>8)throw Error('Unverified schema');
  if(x===null||typeof x==='boolean'||typeof x==='string'&&x.length<=2048&&x.isWellFormed())return x;
  if(typeof x==='number'&&Number.isSafeInteger(x)&&!Object.is(x,-0))return x;
  if(Array.isArray(x)&&!types.isProxy(x)&&Object.getPrototypeOf(x)===Array.prototype&&Reflect.ownKeys(x).length===x.length+1){return Array.from({length:x.length},(_,i)=>{const a=Object.getOwnPropertyDescriptor(x,String(i));if(!a||!Object.hasOwn(a,'value'))throw Error('Unverified schema');return copy(a.value,depth+1);});}
  if(!x||typeof x!=='object'||types.isProxy(x)||![Object.prototype,null].includes(Object.getPrototypeOf(x)))throw Error('Unverified schema');
  const props=Object.getOwnPropertyDescriptors(x),out=Object.create(null);
  for(const k of Reflect.ownKeys(props).sort()){if(typeof k!=='string'||!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(k)||['toJSON','constructor','__proto__','prototype'].includes(k)||!Object.hasOwn(props[k],'value'))throw Error('Unverified schema');out[k]=copy(props[k].value,depth+1);}return out;
 }
 if(!noJsonHooks())throw Error('Unverified schema');const json=JSON.stringify(copy(value,0));if(Buffer.byteLength(json)>8192)throw Error('Unverified schema');return sha(json);
}
const fixtureInput={type:'object',properties:{},required:[],additionalProperties:false};
const fixtureOutput={type:'object',properties:{accountLabel:{type:'string'}},required:['accountLabel'],additionalProperties:false};

const descKeys=['v','realm','projectId','reviewOrigin','rpId','authorityIssuer','authorityAudience','authorityKeySha256','providerKeySha256','issuedAtMs','expiresAtMs','toolkits'];
const trustValues=new WeakMap(),capabilityValues=new WeakSet();
export const isProjectVerifierConnectionCapability=value=>capabilityValues.has(value);
export const PROJECT_LINK_COOKIE='__Host-aimagic-project-link';
function noJsonHooks(){return !Object.hasOwn(Object.prototype,'toJSON')&&!Object.hasOwn(Array.prototype,'toJSON');}
function descriptorTuple(d){return [d.v,d.realm,d.projectId,d.reviewOrigin,d.rpId,d.authorityIssuer,d.authorityAudience,d.authorityKeySha256,d.providerKeySha256,d.issuedAtMs,d.expiresAtMs,d.toolkits.map(x=>[x.toolkit,x.authConfigId,x.policyDigest,profileTuple(x.profile)])];}
const signedBytes=(domain,tuple)=>Buffer.from(domain+'\0'+JSON.stringify(tuple),'utf8');
function validSignature(key,domain,tuple,sig){try{return noJsonHooks()&&typeof sig==='string'&&/^[A-Za-z0-9_-]{86}$/.test(sig)&&Buffer.from(sig,'base64url').toString('base64url')===sig&&verify(null,signedBytes(domain,tuple),key,Buffer.from(sig,'base64url'));}catch{return false;}}
function pinnedEd(value){if(typeof value!=='string'||value.length>8192)throw Error('Invalid verifier key');const key=createPublicKey(value);if(key.asymmetricKeyType!=='ed25519')throw Error('Invalid verifier key');return key;}

// This is intentionally not production authority. There is no default mount or
// environment fallback; signed, distinct fixture keys and reserved origins are
// mandatory even for the injected local adapter.
export function createProjectVerifierTrust({descriptor:d,signature,publicKeyPem,providerPublicKeyPem,uriKey,nonceKey,now=Date.now}={}){
 try{
  if(!noJsonHooks()||!exact(d,descKeys)||d.v!==1||d.realm!=='local-fixture'||!safeId(d.projectId)||!safeId(d.authorityAudience)||!safeHash(d.authorityKeySha256)||!safeHash(d.providerKeySha256)||!validWindow(d.issuedAtMs,d.expiresAtMs,now(),86_400_000))return null;
  const origin=exactCallbackOrigin(d.reviewOrigin),authority=exactCallbackOrigin(d.authorityIssuer);
  if(!origin||!authority||origin===authority||!new URL(origin).hostname.endsWith('.invalid')||!new URL(authority).hostname.endsWith('.invalid')||new URL(origin).hostname!==d.rpId||new URL(origin).port)return null;
  if(!Array.isArray(d.toolkits)||types.isProxy(d.toolkits)||Object.getPrototypeOf(d.toolkits)!==Array.prototype||!d.toolkits.length||d.toolkits.length>16||Reflect.ownKeys(d.toolkits).length!==d.toolkits.length+1)return null;
  const pins=[];for(let i=0;i<d.toolkits.length;i++){const prop=Object.getOwnPropertyDescriptor(d.toolkits,String(i));if(!prop||!Object.hasOwn(prop,'value')||!exact(prop.value,pinKeys))return null;const p=prop.value;if(!safeToolkit(p.toolkit)||!safeId(p.authConfigId)||!safeHash(p.policyDigest)||!validProfilePin(p.profile,p.toolkit)||pins.some(x=>x.toolkit===p.toolkit))return null;pins.push(Object.freeze({...p,profile:p.profile===null?null:Object.freeze({...p.profile})}));}
  const root=pinnedEd(publicKeyPem),provider=pinnedEd(providerPublicKeyPem);
  if(keyHash(root)===keyHash(provider)||keyHash(provider)!==d.providerKeySha256||!Buffer.isBuffer(uriKey)||!Buffer.isBuffer(nonceKey)||uriKey.length!==32||nonceKey.length!==32||uriKey.equals(nonceKey))return null;
  const descriptor=Object.freeze({...d,toolkits:Object.freeze(pins)});
  if(!validSignature(root,'aimagic-project-verifier/local-v1/descriptor',descriptorTuple(descriptor),signature))return null;
  const value=Object.freeze({descriptor,isCurrent:()=>validWindow(descriptor.issuedAtMs,descriptor.expiresAtMs,now(),86_400_000)});
  trustValues.set(value,{provider,uriKey:Buffer.from(uriKey),nonceKey:Buffer.from(nonceKey)});return value;
 }catch{return null;}
}
const safeLink=receipt=>{
 if(!safeId(receipt?.id)||receipt.status!=='INITIATED'||typeof receipt.redirectUrl!=='string'||receipt.redirectUrl.length>4096)return null;
 try{const u=new URL(receipt.redirectUrl);return u.origin==='https://connect.composio.dev'&&!u.username&&!u.password&&!u.hash&&!u.search&&/^\/link\/[A-Za-z0-9_-]{1,200}\/?$/.test(u.pathname)?{id:receipt.id,url:u.href}:null;}catch{return null;}
};
const validUri=v=>typeof v==='string'&&v.length>=16&&Buffer.byteLength(v,'utf8')<=2048&&v.isWellFormed()&&!/[\x00-\x20\x7f]/.test(v);
const validBrowser=b=>exact(b,['principal','browserSessionRef','csrfToken'])&&validPrincipal(b.principal)&&tokenValid(b.browserSessionRef)&&tokenValid(b.csrfToken);
const visible=d=>d?{state:['link_intent','redeem_intent','quarantined'].includes(d.state)?'unknown':d.state,attemptId:d.attemptId,toolkit:d.toolkit,expiresAtMs:d.expiresAtMs}:deny();

// Only explicitly injected signed fixture composition is accepted. Ordinary
// Composio routes and Stage1 do not register these routes or receive this SDK.
export async function createProjectVerifierConnectionCapability({db,client,trust,reauthorizeInstallation,authorizeBrowser,verifyProjectPolicy,now=Date.now}={}){
 const keys=trustValues.get(trust);
 if(!keys||!trust.isCurrent()||typeof db?.collection!=='function'||!/^aimagic_verifier_fixture_[a-f0-9]{24,32}$/.test(db.databaseName??'')||
  !['use'].every(k=>typeof client?.[k]==='function')||typeof client?.connectedAccounts?.list!=='function'||typeof client?.connectedAccounts?.completeAuth!=='function'||
  ![reauthorizeInstallation,authorizeBrowser,verifyProjectPolicy].every(fn=>typeof fn==='function'))return null;
 const dbClient=db.client,dbOptions=dbClient?.options;
 if(dbOptions?.directConnection!==true||dbOptions.srvHost||!Array.isArray(dbOptions.hosts)||dbOptions.hosts.length!==1||dbOptions.hosts[0].host!=='127.0.0.1')return null;
 try{const hello=await dbClient.db('admin').command({hello:1});if(hello.isWritablePrimary!==true||typeof hello.setName!=='string'||!Array.isArray(hello.hosts)||hello.hosts.length!==1||hello.hosts[0]!=='127.0.0.1:'+dbOptions.hosts[0].port)return null;}catch{return null;}
 // Namespace naming alone does not establish fixture ownership. Require the
 // exact independently provisioned majority marker before indexes or SDK.
 try{const marker=await db.collection('fixture_marker').findOne({_id:db.databaseName,purpose:'synthetic-project-verifier'},READ);
  if(!exact(marker,['_id','purpose'])||marker._id!==db.databaseName||marker.purpose!=='synthetic-project-verifier')return null;
 }catch{return null;}
 if(!trust.isCurrent())return null;
 const d=trust.descriptor,attempts=db.collection('project_verifier_attempts'),callbacks=db.collection('project_verifier_callbacks');
 if(![attempts,callbacks].every(c=>typeof c.createIndex==='function'&&typeof c.findOne==='function'&&typeof c.updateOne==='function'&&typeof c.insertOne==='function'))return null;
 try{
  await attempts.createIndex({projectId:1,owner:1},{unique:true,partialFilterExpression:{unresolved:true},name:'one_unresolved_owner',...WRITE});
  await attempts.createIndex({projectId:1,setupHash:1},{unique:true,name:'unique_setup_handle',...WRITE});
  await attempts.createIndex({projectId:1,browserContinuationHash:1},{unique:true,partialFilterExpression:{browserContinuationHash:{$type:'string'}},name:'one_browser_continuation',...WRITE});
  await attempts.createIndex({projectId:1,uriDigest:1},{unique:true,partialFilterExpression:{uriDigest:{$type:'string'}},name:'one_uri_dispatch',...WRITE});
  await callbacks.createIndex({projectId:1,handleHash:1},{unique:true,name:'unique_callback_handle',...WRITE});
  await callbacks.createIndex({purgeAt:1},{expireAfterSeconds:0,name:'purge_callback_ciphertext',...WRITE});
 }catch{return null;}
 const live=()=>trust.isCurrent()&&noJsonHooks();
 const current=async p=>{try{return live()&&validPrincipal(p)&&samePrincipal(await reauthorizeInstallation(Object.freeze({...p})),p)&&live();}catch{return false;}};
 const pin=toolkit=>d.toolkits.find(p=>p.toolkit===toolkit);
 const hmac=(domain,value)=>createHmac('sha256',keys.nonceKey).update(domain+'\0'+value).digest('hex');
 const read=id=>attempts.findOne({_id:id,projectId:d.projectId},READ);
 const findSetup=handle=>tokenValid(handle)?attempts.findOne({projectId:d.projectId,setupHash:hmac('setup',handle)},READ):null;
 const ownerPending=p=>attempts.findOne({projectId:d.projectId,owner:p.owner,unresolved:true},READ);
 const active=doc=>doc&&live()&&now()<doc.expiresAtMs;
 const opts=()=>({signal:AbortSignal.timeout(10_000),maxRetries:0});
 async function transition(doc,state,fields={},requireFresh=true){
  if(!doc||!live()||requireFresh&&!active(doc))return null;
  const next={state,revision:doc.revision+1,...fields};
  try{const r=await attempts.updateOne({_id:doc._id,projectId:d.projectId,revision:doc.revision,state:doc.state,owner:doc.owner,...(requireFresh&&{expiresAtMs:{$gt:now()}})},{$set:next},WRITE);
   if(r?.acknowledged&&r.matchedCount===1)return {...doc,...next};
  }catch{/* Ambiguous acknowledgement is never an admission witness. */}
  return null;
 }
 async function attest(doc,purpose,connectionRevision='',profile=null){
  if(!active(doc))return false;
  const nonce=token(),scope=Object.freeze({v:1,purpose,projectId:d.projectId,owner:doc.owner,toolkit:doc.toolkit,authConfigId:doc.authConfigId,policyDigest:doc.policyDigest,sessionId:doc.sessionId,sessionPolicyFingerprint:doc.sessionPolicyFingerprint,accountId:doc.expectedAccountId??'',connectionRevision,profile,nonce});
  let result;try{result=await verifyProjectPolicy(scope);}catch{return false;}
  const claim=result?.claim;
  if(!exact(result,['claim','signature'])||!exact(claim,[...Object.keys(scope),'issuedAtMs','expiresAtMs'])||!Object.entries(scope).every(([k,v])=>k==='profile'?sameProfile(claim[k],v):claim[k]===v)||!validWindow(claim.issuedAtMs,claim.expiresAtMs,now(),60_000)||!active(doc))return false;
  return validSignature(keys.provider,'aimagic-project-verifier/local-v1/provider',[...Object.values(scope),claim.issuedAtMs,claim.expiresAtMs],result.signature)?claim.expiresAtMs:false;
 }
 async function freshSession(doc,{connected=false,pending=false}={}){
  if(!active(doc)||!await current(doc.principal))return null;
  const options=opts(),session=await client.use(doc.sessionId,undefined,options);
  assertPrivateSession(session,doc.owner,doc.sessionId);
  if(session.config?.auth_configs?.[doc.toolkit]!==doc.authConfigId)return null;
  const proof=await resolveVerifiedConnection({sdk:client,session,owner:doc.owner,toolkit:doc.toolkit,...((connected||pending)&&{expectedAccountId:doc.expectedAccountId}),signal:options.signal});
  if(options.signal.aborted||proof.sessionPolicyFingerprint!==doc.sessionPolicyFingerprint||proof.sessionId!==doc.sessionId||proof.owner!==doc.owner||proof.toolkit!==doc.toolkit)return null;
  if(!connected&&!pending)return proof.status==='disconnected'&&!proof.accountId?{session,proof}:null;
  if(pending?proof.status!=='pending'||proof.accountId!==doc.expectedAccountId:!hasMutationConnectionProof(proof)||proof.accountId!==doc.expectedAccountId)return null;
  // Independent auth config binding, not a caller label or unfiltered global list.
  const result=await client.connectedAccounts.list({userIds:[doc.owner],accountType:'PRIVATE',toolkitSlugs:[doc.toolkit],authConfigIds:[doc.authConfigId],...(connected&&{statuses:['ACTIVE']}),limit:100},options);
  if(options.signal.aborted||!Array.isArray(result?.items)||result.cursor!=null||result.nextCursor!=null&&result.nextCursor!==''||result.totalPages!==undefined&&result.totalPages!==1||result.items.length!==1)return null;
  const row=result.items[0];if(row.id!==doc.expectedAccountId||row.toolkit?.slug!==doc.toolkit||row.authConfig?.id!==doc.authConfigId||row.isDisabled!==false||(connected?row.status!=='ACTIVE':!['INITIATED','INITIALIZING'].includes(row.status))||row.updatedAt!==proof.connectionRevision||
   [row.userId,row.user_id].some(v=>v!==undefined&&v!==doc.owner)||[row.experimental?.accountType,row.experimental?.account_type].some(v=>v!==undefined&&v!=='PRIVATE')||row.experimental?.aclConfigForShared!=null||row.experimental?.acl_config_for_shared!=null)return null;
  return {session,proof};
 }
 async function observeProfile(doc,proof){
  const selected=pin(doc.toolkit)?.profile;
  if(selected===null)return null;
  if(!validProfilePin(selected,doc.toolkit)||selected.inputSchemaSha256!==schemaHash(fixtureInput)||selected.outputSchemaSha256!==schemaHash(fixtureOutput)||!active(doc)||!await current(doc.principal)||typeof client.tools?.getRawComposioToolBySlug!=='function'||typeof client.tools?.execute!=='function')throw Error('Unverified fixture profile');
  const options=opts(),meta=await client.tools.getRawComposioToolBySlug(selected.tool,{version:selected.version},options);
  if(meta?.slug!==selected.tool||meta?.toolkit?.slug!==doc.toolkit||meta?.version!==selected.version||schemaHash(meta.inputParameters)!==selected.inputSchemaSha256||schemaHash(meta.outputParameters)!==selected.outputSchemaSha256||options.signal.aborted||!await current(doc.principal)||!active(doc))throw Error('Unverified fixture profile');
  // Closed, read-only synthetic profile only. No arbitrary args, provider
  // metadata as authority, user labels, tokens, or real Gmail implementation.
  const response=await client.tools.execute(selected.tool,{userId:doc.owner,connectedAccountId:doc.expectedAccountId,version:selected.version,arguments:{},allowTracing:false},options);
  if(options.signal.aborted||!exact(response,['successful','data','error'])||response.successful!==true||response.error!==null||!exact(response.data,['accountLabel'])||
   typeof response.data.accountLabel!=='string'||!(/^[A-Za-z0-9._+-]{1,80}@[A-Za-z0-9.-]{1,100}\.invalid$/.test(response.data.accountLabel))||!await current(doc.principal)||!active(doc))throw Error('Unverified fixture profile');
  const confirmed=await freshSession(doc,{connected:true});if(!confirmed||confirmed.proof.connectionRevision!==proof.connectionRevision)throw Error('Unverified fixture profile');
  return Object.freeze({...selected,projectionSha256:sha(signedBytes('aimagic-project-verifier/local-v1/profile',[doc.owner,doc.expectedAccountId,proof.connectionRevision,response.data.accountLabel]))});
 }
 async function start({principal,toolkit,sessionId,sessionPolicyFingerprint,clientRequestId}={}){
  if(!validPrincipal(principal)||!pin(toolkit)||!safeId(sessionId)||!safeHash(sessionPolicyFingerprint)||!safeUuid(clientRequestId)||!await current(principal))return deny();
  const selected=pin(toolkit),handle=token(),attemptId=randomUUID(),at=now();
  const doc={_id:attemptId,v:1,projectId:d.projectId,owner:principal.owner,principal:{...principal},toolkit,authConfigId:selected.authConfigId,policyDigest:selected.policyDigest,sessionId,sessionPolicyFingerprint,clientRequestId,attemptId,revision:0,state:'prepared',unresolved:true,createdAtMs:at,expiresAtMs:Math.min(at+TTL,d.expiresAtMs),setupHash:hmac('setup',handle)};
  try{
   const pending=await ownerPending(principal);
   if(pending){
    if(!['prepared','setup_bound'].includes(pending.state)||pending.expiresAtMs>now()||!samePrincipal(pending.principal,principal)||!await transition(pending,'not_run',{unresolved:false,setupNonceHash:null},false))return {state:'busy'};
   }
   // Existing active connections with no positive verifier record cannot be
   // promoted by the new lane. No provider authorize until browser proof.
   const r=await attempts.insertOne(doc,WRITE);if(!r?.acknowledged||!await current(principal))return unknown();
   return {...visible(doc),setupUrl:d.reviewOrigin+'/v3/composio/project-verifier/setup/'+handle};
  }catch{return {state:'busy'};}
 }
 async function browserFor(request,phase,doc,csrf,setupHandle){
  try{const b=await authorizeBrowser(request,{phase,...(doc&&{principal:doc.principal,attemptId:doc.attemptId}),...(csrf!==undefined&&{csrf}),...(setupHandle!==undefined&&{setupHandle})});
   if(!validBrowser(b)||csrf!==undefined&&b.csrfToken!==csrf||doc&&!samePrincipal(b.principal,doc.principal)||!await current(b.principal))return null;return b;
  }catch{return null;}
 }
 const sameBrowser=(doc,b)=>b&&samePrincipal(doc.principal,b.principal)&&doc.browserSessionRef===hmac('browser',b.browserSessionRef);
 async function setupGet(request,handle){
  const doc=await findSetup(handle);if(!active(doc)||doc.state!=='prepared')return deny();
  const b=await browserFor(request,'setup-get',doc,undefined,handle);if(!b)return deny();
  const nonce=token(),next=await transition(doc,'setup_bound',{browserSessionRef:hmac('browser',b.browserSessionRef),setupNonceHash:hmac('setup-nonce',nonce)});
  if(!next)return deny();
  const latest=await browserFor(request,'setup-get',next,undefined,handle);
  return active(next)&&sameBrowser(next,latest)&&latest.csrfToken===b.csrfToken?{state:'setup_bound',toolkit:doc.toolkit,nonce,csrf:b.csrfToken}:deny();
 }
 async function setupPost(request,handle,{nonce,csrf}={}){
  const doc=await findSetup(handle);if(!active(doc)||doc.state!=='setup_bound'||!tokenValid(nonce)||!tokenValid(csrf)||doc.setupNonceHash!==hmac('setup-nonce',nonce))return deny();
  const b=await browserFor(request,'setup-post',doc,csrf,handle);if(!sameBrowser(doc,b))return deny();
  let fresh;try{const proof=await attest(doc,'before-link');fresh=proof&&await freshSession(doc);if(!fresh||!proof){const stopped=await transition(doc,'not_run',{unresolved:false,setupNonceHash:null});return stopped?visible(stopped):unknown();}if(!sameBrowser(doc,await browserFor(request,'setup-post',doc,csrf,handle)))return deny();}catch{return deny();}
  const intent=await transition(doc,'link_intent',{setupNonceHash:null});if(!intent)return unknown();
  // Never repeat if intent exists. Do not expose an uncommitted provider link.
  let deadline;try{const proof=await attest(intent,'before-link');fresh=proof&&await freshSession(intent);deadline=fresh&&await attest(intent,'before-link');}catch{}
  if(!fresh||!deadline||!sameBrowser(intent,await browserFor(request,'setup-post',intent,csrf,handle))||!active(intent)||now()>=deadline){
   const stopped=await transition(intent,'not_run',{unresolved:false},false);return stopped?visible(stopped):unknown();
  }
  let link;try{link=safeLink(await fresh.session.authorize(doc.toolkit,{experimental:{accountType:'PRIVATE'}},opts()));}catch{return unknown();}
  if(!link)return unknown();
  const browserContinuation=token();
  const ready=await transition(intent,'link_issued',{expectedAccountId:link.id,browserContinuationHash:hmac('browser-continuation',browserContinuation)});if(!ready||!sameBrowser(ready,await browserFor(request,'setup-post',ready,csrf,handle))||!active(ready))return unknown();
  return {...visible(ready),redirectUrl:link.url,browserContinuation};
 }
 function encrypt(uri,digest,expiresAtMs){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',keys.uriKey,iv);cipher.setAAD(Buffer.from(d.projectId+'\0'+digest+'\0'+expiresAtMs));
  return {iv:iv.toString('base64url'),cipher:Buffer.concat([cipher.update(uri,'utf8'),cipher.final()]).toString('base64url'),tag:cipher.getAuthTag().toString('base64url')};
 }
 function decrypt(row){
  const dec=createDecipheriv('aes-256-gcm',keys.uriKey,Buffer.from(row.iv,'base64url'));dec.setAAD(Buffer.from(d.projectId+'\0'+row.uriDigest+'\0'+row.expiresAtMs));dec.setAuthTag(Buffer.from(row.tag,'base64url'));
  const uri=Buffer.concat([dec.update(Buffer.from(row.cipher,'base64url')),dec.final()]).toString('utf8');
  if(!validUri(uri)||hmac('uri',uri)!==row.uriDigest)throw Error('Invalid staged URI');return uri;
 }
 async function stageCallback(uri){
  if(!live()||!validUri(uri))return deny();
  const digest=hmac('uri',uri),at=now(),handle=token(),expiresAtMs=Math.min(at+CALLBACK_TTL,d.expiresAtMs);
  // Fixed bounded slots, not an unbounded unsolicited URI collection. Live
  // slot collisions deny. The separate durable attempt's URI digest is unique
  // and never cleared on expiry or unknown outcome.
  const slot=parseInt(digest.slice(0,8),16)%SLOTS,id=d.projectId+':'+slot;
  const record={projectId:d.projectId,handleHash:hmac('callback',handle),uriDigest:digest,expiresAtMs,purgeAt:new Date(expiresAtMs),...encrypt(uri,digest,expiresAtMs)};
  try{
   if(await attempts.findOne({projectId:d.projectId,uriDigest:digest},READ))return deny();
   const r=await callbacks.updateOne({_id:id,$or:[{expiresAtMs:{$lte:at}},{expiresAtMs:{$exists:false}}]},{$set:record},{...WRITE,upsert:true});
   if(!r?.acknowledged||r.matchedCount!==1&&r.upsertedCount!==1||!live())return deny();
   return {state:'staged',continuation:handle};
  }catch{return deny();}
 }
 // The provider callback contains no account, toolkit or attempt. A separate
 // pre-link cookie is an opaque lookup only, never identity. Resolve its exact
 // durable original attempt BEFORE calling the independently authenticated
 // browser authorizer; never infer an installation from a mailbox or CID.
 const callbackTarget=async request=>{
  const raw=request?.headers?.cookie;
  if(typeof raw!=='string'||raw.length>4096)return null;
  const values=raw.split(';').map(x=>x.trim()).filter(x=>x.startsWith(PROJECT_LINK_COOKIE+'='));
  if(values.length!==1)return null;
  const value=values[0].slice(PROJECT_LINK_COOKIE.length+1);
  return tokenValid(value)?attempts.findOne({projectId:d.projectId,browserContinuationHash:hmac('browser-continuation',value),unresolved:true},READ):null;
 };
 const callbackRow=async handle=>tokenValid(handle)?callbacks.findOne({projectId:d.projectId,handleHash:hmac('callback',handle),expiresAtMs:{$gt:now()}},READ):null;
 async function callbackGet(request,handle){
  const row=await callbackRow(handle);if(!row||!live())return deny();
  const doc=await callbackTarget(request);if(!active(doc)||doc.state!=='link_issued'||!safeId(doc.expectedAccountId))return deny();
  const b=await browserFor(request,'callback-get',doc);if(!sameBrowser(doc,b))return deny();
  const nonce=token(),next=await transition(doc,'callback_bound',{callbackHandleHash:row.handleHash,callbackNonceHash:hmac('callback-nonce',nonce)});
  if(!next)return deny();
  const latest=await browserFor(request,'callback-get',next);
  return active(next)&&row.expiresAtMs>now()&&sameBrowser(next,latest)&&latest.csrfToken===b.csrfToken?{state:'callback_bound',toolkit:doc.toolkit,nonce,csrf:b.csrfToken}:deny();
 }
 async function confirm(request,handle,{nonce,csrf}={}){
  if(!tokenValid(nonce)||!tokenValid(csrf))return deny();
  const row=await callbackRow(handle);if(!row||!live())return deny();
  const doc=await callbackTarget(request);
  if(!active(doc)||doc.state!=='callback_bound'||doc.callbackHandleHash!==row.handleHash||doc.callbackNonceHash!==hmac('callback-nonce',nonce)||!safeId(doc.expectedAccountId))return deny();
  const b=await browserFor(request,'callback-post',doc,csrf);if(!sameBrowser(doc,b))return deny();
  let uri;
  try{
   uri=decrypt(row);
   // Existing connection must not already be active without verified proof.
   if(!await attest(doc,'before-redeem')||!await freshSession(doc,{pending:true})||!sameBrowser(doc,await browserFor(request,'callback-post',doc,csrf)))return deny();
  }catch{return deny();}
  // Unique index and exact owner/attempt CAS are the dispatch admission. Never
  // reconcile ambiguous CAS as a fresh permit. No raw session URI is durable here.
  const intent=await transition(doc,'redeem_intent',{uriDigest:row.uriDigest,callbackNonceHash:null});if(!intent)return unknown();
  // Remove only this exact staged ciphertext. The durable unique digest
  // remains on the attempt even when a provider outcome is unknown.
  try{const cleared=await callbacks.updateOne({_id:row._id,projectId:d.projectId,handleHash:row.handleHash,uriDigest:row.uriDigest},{$unset:{cipher:'',iv:'',tag:''}},WRITE);if(!cleared?.acknowledged||cleared.matchedCount!==1)return unknown();}catch{return unknown();}
  let deadline;try{if(await freshSession(intent,{pending:true}))deadline=await attest(intent,'before-redeem');}catch{}
  if(!deadline||!sameBrowser(intent,await browserFor(request,'callback-post',intent,csrf))||!active(intent)||now()>=deadline||row.expiresAtMs<=now()){
   const stopped=await transition(intent,'redeem_not_run',{},false);return stopped?visible(stopped):unknown();
  }
  let receipt;try{receipt=await client.connectedAccounts.completeAuth({userId:intent.owner,sessionUri:uri},opts());}catch{return unknown();}
  if(!active(intent)||!exact(receipt,['connectedAccountId','toolkitSlug'])||receipt.connectedAccountId!==intent.expectedAccountId||receipt.toolkitSlug!==intent.toolkit){await transition(intent,'quarantined',{},false);return unknown();}
  try{
   const final=await freshSession(intent,{connected:true});
   if(!final||!sameBrowser(intent,await browserFor(request,'callback-post',intent,csrf)))return unknown();
   const proofAgain=await freshSession(intent,{connected:true});if(!proofAgain||proofAgain.proof.connectionRevision!==final.proof.connectionRevision)return unknown();
   const profile=await observeProfile(intent,proofAgain.proof);
   const proofDeadline=await attest(intent,'after-redeem',proofAgain.proof.connectionRevision,profile);
   if(!proofDeadline||!sameBrowser(intent,await browserFor(request,'callback-post',intent,csrf))||!active(intent)||now()>=proofDeadline)return unknown();
   const verified=await transition(intent,'verified_active',{verifiedConnectionRevision:final.proof.connectionRevision,verifiedProfile:profile,unresolved:false});
   // Acknowledged durable verification is not permission to disclose to a
   // stale browser. Recheck exact native/browser authority after the awaited
   // commit, and the original signed deadline immediately before response.
   return verified&&sameBrowser(verified,await browserFor(request,'callback-post',verified,csrf))&&active(verified)&&now()<proofDeadline?visible(verified):unknown();
  }catch{return unknown();}
 }
 async function status({principal,attemptId}={}){
  if(!validPrincipal(principal)||!safeUuid(attemptId)||!await current(principal))return deny();
  let doc=await read(attemptId);if(!doc||!samePrincipal(doc.principal,principal)||!await current(principal))return deny();
  if(['prepared','setup_bound'].includes(doc.state)&&doc.expiresAtMs<=now())doc=await transition(doc,'not_run',{unresolved:false,setupNonceHash:null},false)??doc;
  return await current(principal)?visible(doc):deny();
 }
 async function allowsConnectedProof(proof){
  if(!live()||!hasMutationConnectionProof(proof)||!pin(proof.toolkit))return false;
  const doc=await attempts.findOne({projectId:d.projectId,owner:proof.owner,toolkit:proof.toolkit,expectedAccountId:proof.accountId,sessionId:proof.sessionId,sessionPolicyFingerprint:proof.sessionPolicyFingerprint,state:'verified_active',verifiedConnectionRevision:proof.connectionRevision},READ);
  if(!doc||doc.authConfigId!==pin(proof.toolkit).authConfigId||doc.policyDigest!==pin(proof.toolkit).policyDigest||!await current(doc.principal))return false;
  try{const actual=await freshSession(doc,{connected:true});if(!actual||actual.proof.connectionRevision!==proof.connectionRevision)return false;
   const profile=await observeProfile(doc,actual.proof);if(!sameProfile(doc.verifiedProfile,profile))return false;
   const deadline=await attest(doc,'connected-access',actual.proof.connectionRevision,profile);return !!deadline&&await current(doc.principal)&&now()<deadline&&active(doc);
  }catch{return false;}
 }
 async function allowsReviewedProfile(proof){
  if(!proof||!pin(proof.toolkit)?.profile||!await allowsConnectedProof(proof))return false;
  // Only an evidence predicate for the local fixture, not a mutation grant.
  const doc=await attempts.findOne({projectId:d.projectId,owner:proof.owner,toolkit:proof.toolkit,expectedAccountId:proof.accountId,sessionId:proof.sessionId,state:'verified_active',verifiedConnectionRevision:proof.connectionRevision},READ);
  return !!doc&&exact(doc.verifiedProfile,profileKeys)&&safeHash(doc.verifiedProfile.projectionSha256)&&await current(doc.principal)&&active(doc);
 }
 const capability=Object.freeze({trust,start,status,setupGet,setupPost,stageCallback,callbackGet,confirm,allowsConnectedProof,allowsReviewedProfile});capabilityValues.add(capability);return capability;
}
