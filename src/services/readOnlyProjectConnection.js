
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { COMPOSIO_PROJECT_METADATA, lookupComposioProviderBinding } from '../routes/composioProviderRegistry.js';
import { validConnectionPrincipal } from '../routes/composioConnectionAttempts.js';
import { assertPrivateSession, resolveVerifiedConnection,isPrivateProviderAccount } from '../routes/composioConnectionProof.js';
import { GOOGLE_CALENDAR_READ_TOOLS, verifiedReadContract } from './composioActionPolicy.js';

export const READONLY_CONNECT_BASE='/v3/composio/project-verifier';
export const CONNECT_CALLBACK_COOKIE='__Host-aimagic-readonly-link';
const COLLECTION='composio_readonly_connection_attempts', CALLBACKS='composio_readonly_connection_callbacks';
const TTL=600_000, URI_TTL=120_000;
const READ={readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000};
const WRITE={writeConcern:{w:'majority'},timeoutMS:5000};
const ID=/^[A-Za-z0-9_-]{1,160}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH=/^[a-f0-9]{64}$/;
const TOKEN=/^[A-Za-z0-9_-]{43}$/;
// Only toolkits with existing reviewed read execution contracts are eligible.
const SUPPORTED=new Set(['gmail','notion','github','googlesheets','googledrive','googlecalendar']);
const principalKeys=['owner','accountId','installationId','sessionEpoch','product'];
const token=()=>randomBytes(32).toString('base64url');
const tokenValid=v=>typeof v==='string'&&TOKEN.test(v)&&Buffer.from(v,'base64url').toString('base64url')===v;
const validId=v=>typeof v==='string'&&ID.test(v);
const validUuid=v=>typeof v==='string'&&UUID.test(v);
const validUri=v=>typeof v==='string'&&v.length>=16&&Buffer.byteLength(v)<=2048&&v.isWellFormed()&&!/[\x00-\x20\x7f]/.test(v);
const exact=(v,keys)=>v&&typeof v==='object'&&!types.isProxy(v)&&
  [Object.prototype,null].includes(Object.getPrototypeOf(v))&&Reflect.ownKeys(v).length===keys.length&&
  keys.every(k=>Object.hasOwn(Object.getOwnPropertyDescriptors(v)[k]??{},'value'));
const validPrincipal=p=>exact(p,principalKeys)&&validConnectionPrincipal(p)&&p.product==='flow';
const samePrincipal=(a,b)=>validPrincipal(a)&&validPrincipal(b)&&principalKeys.every(k=>a[k]===b[k]);
const denied=()=>({state:'unavailable'}), unknown=()=>({state:'unknown'});
const publicAttempt=d=>({attemptId:d.attemptId,toolkit:d.toolkit,
  state:['link_intent','link_receipt','redeem_intent','quarantined'].includes(d.state)?'unknown':d.state,expiresAtMs:d.expiresAtMs});
const configBrands=new WeakSet();

/** Deliberately separate from independent reviewed-write authority. A server
 * deployment must explicitly approve exact managed read toolkits, provider
 * project, real HTTPS ingress and no-query-log policy. Default is disabled. */
export function readReadOnlyConnectionConfig(env=process.env){
 try{
  if(env.COMPOSIO_READONLY_CONNECT_ENABLED!=='true'||env.COMPOSIO_PROJECT_VERIFIER_ENABLED==='true'||env.EXTERNAL_REVIEW_SETUP_ENABLED==='true'||
     env.COMPOSIO_READONLY_CONNECT_PROJECT_ID!==COMPOSIO_PROJECT_METADATA.projectId||
     env.COMPOSIO_READONLY_CONNECT_ORIGIN!==new URL(COMPOSIO_PROJECT_METADATA.targetCallbackUrl).origin||
     env.COMPOSIO_READONLY_CONNECT_LOG_POLICY_VERIFIED!=='true'||
     !['direct-tls','render-local-proxy'].includes(env.COMPOSIO_READONLY_CONNECT_INGRESS)||
     env.COMPOSIO_READONLY_CONNECT_INGRESS==='render-local-proxy'&&env.RENDER!=='true'||
     !tokenValid(env.COMPOSIO_READONLY_CONNECT_SECRET))return null;
  const list=typeof env.COMPOSIO_READONLY_CONNECT_TOOLKITS==='string'?env.COMPOSIO_READONLY_CONNECT_TOOLKITS.split(','):[];
  if(!list.length||list.length>SUPPORTED.size||new Set(list).size!==list.length||list.some(s=>!SUPPORTED.has(s)))return null;
  const pins=Object.freeze(Object.fromEntries(list.map(s=>[s,lookupComposioProviderBinding(s).authConfigId])));
  const hidden=Buffer.from(env.COMPOSIO_READONLY_CONNECT_SECRET,'base64url');
  const derive=purpose=>createHmac('sha256',hidden).update('aimagic-readonly-connect/v1/'+purpose).digest();
  const config=Object.freeze({projectId:env.COMPOSIO_READONLY_CONNECT_PROJECT_ID,origin:env.COMPOSIO_READONLY_CONNECT_ORIGIN,
    ingress:env.COMPOSIO_READONLY_CONNECT_INGRESS,linksEnabled:env.COMPOSIO_READONLY_CONNECT_LINKS_ENABLED==='true',pins,macKey:derive('lookup'),uriKey:derive('callback-uri')});
  configBrands.add(config);return config;
 }catch{return null;}
}
function strictReadOnlyIngress(request,origin,ingress){
 if(request.headers?.host!==new URL(origin).host)return false;
 const h=request.headers??{},socket=request.raw?.socket;
 if(['forwarded','x-forwarded-host','x-original-url','x-rewrite-url'].some(k=>Object.hasOwn(h,k)))return false;
 if(ingress==='direct-tls')return socket?.encrypted===true&&request.protocol==='https'&&!Object.hasOwn(h,'x-forwarded-proto');
 // Only an independently verified platform-local TLS proxy may terminate
 // TLS. An arbitrary remote socket plus forged forwarding header never works.
 return ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(socket?.remoteAddress)&&h['x-forwarded-proto']==='https';
}
export function verifyReadOnlyConnectIngress(request,config){
 return configBrands.has(config)&&strictReadOnlyIngress(request,config.origin,config.ingress);
}
// Harmless deployment probe: no SDK, auth, DB or secret is needed. Reuses
// the exact production ingress check; it must never advertise during linking.
export function verifyRenderReadOnlyIngressProbe(request,env=process.env){
 return env.COMPOSIO_READONLY_CONNECT_INGRESS_PROBE_ENABLED==='true'&&env.RENDER==='true'&&
  env.COMPOSIO_READONLY_CONNECT_LINKS_ENABLED!=='true'&&
  strictReadOnlyIngress(request,new URL(COMPOSIO_PROJECT_METADATA.targetCallbackUrl).origin,'render-local-proxy');
}
function safeLink(receipt){
 try{
  const u=new URL(receipt?.redirectUrl);
  return validId(receipt.id)&&receipt.status==='INITIATED'&&u.origin==='https://connect.composio.dev'&&
    !u.username&&!u.password&&!u.search&&!u.hash&&/^\/link\/[A-Za-z0-9_-]{1,200}\/?$/.test(u.pathname)?{id:receipt.id,url:u.href}:null;
 }catch{return null;}
}
function callbackCookie(request){
 const raw=request?.headers?.cookie;
 if(typeof raw!=='string'||raw.length>8192)return null;
 const prefix=CONNECT_CALLBACK_COOKIE+'=',entries=raw.split(';').map(v=>v.trim()).filter(v=>v.startsWith(prefix));
 if(entries.length!==1)return null;
 const value=entries[0].slice(prefix.length);return tokenValid(value)?value:null;
}
function privateAccountRow(row,doc,statuses){
 return row?.id===doc.expectedAccountId&&row.toolkit?.slug===doc.toolkit&&row.authConfig?.id===doc.authConfigId&&
  row.isDisabled===false&&row.authConfig.isDisabled===false&&statuses.includes(row.status)&&
  [row.userId,row.user_id].every(v=>v===undefined||v===doc.owner)&&
  isPrivateProviderAccount(row);
}

/** Persistent read fence is intentionally independent of the enablement flag.
 * If a link crossed the provider boundary, a rollback or disabled capability
 * cannot accidentally admit a newly activated unverified provider account. */
export async function readOnlyConnectionProofAllowed(db,proof){
 if(!db||proof?.status!=='connected'||!validId(proof.owner)||!validId(proof.toolkit)||!validId(proof.accountId)||!validId(proof.sessionId))return false;
 try{
  const attempts=db.collection(COLLECTION), scope={projectId:COMPOSIO_PROJECT_METADATA.projectId,owner:proof.owner,toolkit:proof.toolkit};
  // Once an external link can exist, the provider callback URI can refer
  // to a different toolkit of this same owner. Until exact redemption is
  // independently confirmed, do not admit ANY new or existing read proof
  // for this owner. One ordered query avoids a gap between fence checks.
  const last=await attempts.findOne({
    projectId:scope.projectId,owner:scope.owner,$or:[
      {unresolved:true,$or:[{toolkit:scope.toolkit},{state:{$nin:['prepared','setup_bound']}}]},
      {toolkit:scope.toolkit,state:'verified_active'},
    ],
  },{...READ,sort:{unresolved:-1,createdAtMs:-1}});
  return !last||last.unresolved!==true&&last.expectedAccountId===proof.accountId&&last.sessionId===proof.sessionId;
 }catch{return false;}
}
const brands=new WeakSet();
export const isReadOnlyProjectConnection=value=>brands.has(value);

/** Read-only connection setup. App-login OTP browser proof is intentionally
 * sufficient for connection identity, but is not a reviewed mutation grant.
 * All provider calls use the server-owned session/account and no retries. */
export async function createReadOnlyProjectConnection({config,db,sdk,currentPrincipal,authorizeBrowser,now=Date.now}={}){
 if(!configBrands.has(config)||!db||typeof db.collection!=='function'||!sdk||typeof sdk.use!=='function'||
   typeof sdk.authConfigs?.list!=='function'||typeof sdk.connectedAccounts?.list!=='function'||
   typeof sdk.connectedAccounts?.completeAuth!=='function'||typeof currentPrincipal!=='function'||typeof authorizeBrowser!=='function')return null;
 const attempts=db.collection(COLLECTION),callbacks=db.collection(CALLBACKS),sessions=db.collection('composio_sessions');
 try{
  await attempts.createIndex({projectId:1,owner:1},{unique:true,partialFilterExpression:{unresolved:true},name:'one_readonly_connection_owner',...WRITE});
  await attempts.createIndex({projectId:1,owner:1,toolkit:1,unresolved:-1,createdAtMs:-1},{name:'readonly_owner_toolkit_fence',...WRITE});
  await attempts.createIndex({projectId:1,owner:1,clientRequestId:1},{unique:true,name:'readonly_client_request_once',...WRITE});
  await callbacks.createIndex({purgeAt:1},{expireAfterSeconds:0,name:'readonly_callback_ciphertext_expiry',...WRITE});
  await attempts.createIndex({projectId:1,setupHash:1},{unique:true,name:'readonly_setup_handle',...WRITE});
  await attempts.createIndex({projectId:1,browserLinkHash:1},{unique:true,partialFilterExpression:{browserLinkHash:{$type:'string'}},name:'readonly_browser_link',...WRITE});
  await attempts.createIndex({projectId:1,callbackHash:1},{unique:true,partialFilterExpression:{callbackHash:{$type:'string'}},name:'readonly_callback_handle',...WRITE});
  await attempts.createIndex({projectId:1,uriDigest:1},{unique:true,partialFilterExpression:{uriDigest:{$type:'string'}},name:'readonly_uri_once',...WRITE});
 }catch{return null;}
 const projectId=config.projectId;
 const mac=(purpose,value)=>createHmac('sha256',config.macKey).update(purpose+'\0'+value).digest('hex');
 const active=d=>d?.unresolved===true&&d.expiresAtMs>now()&&validPrincipal(d.principal);
 const opts=()=>({signal:AbortSignal.timeout(10_000),maxRetries:0});
 const current=async p=>{try{return validPrincipal(p)&&samePrincipal(p,await currentPrincipal(Object.freeze({...p})));}catch{return false;}};
 const read=id=>attempts.findOne({_id:id,projectId},READ);
 const readSetup=handle=>tokenValid(handle)?attempts.findOne({projectId,setupHash:mac('setup',handle)},READ):null;
 const readLink=request=>{const cookie=callbackCookie(request);return cookie?attempts.findOne({projectId,browserLinkHash:mac('link',cookie),unresolved:true},READ):null;};
 async function change(d,state,fields={},unset={},requireLive=true){
  if(!d||requireLive&&!active(d))return null;
  const update={state,revision:d.revision+1,...fields};
  const query={_id:d._id,projectId,owner:d.owner,revision:d.revision,state:d.state,unresolved:true,...(requireLive&&{expiresAtMs:{$gt:now()}})};
  try{const r=await attempts.updateOne(query,{$set:update,...(Object.keys(unset).length&&{$unset:unset})},WRITE);if(r?.acknowledged&&r.matchedCount===1)return {...d,...update};}catch{}
  return null;
 }
 async function sameBrowser(d,request,phase,{csrf,setupHandle}={}){
  try{
   if(!active(d)||!await current(d.principal))return null;
   const p=await authorizeBrowser(request,{phase,principal:d.principal,attemptId:d.attemptId,...(setupHandle&&{setupHandle}),...(csrf&&{csrf})});
   if(!exact(p,['principal','browserSessionRef','csrfToken'])||!samePrincipal(d.principal,p.principal)||
      !tokenValid(p.browserSessionRef)||!tokenValid(p.csrfToken)||csrf&&csrf!==p.csrfToken||
      d.browserSessionHash&&mac('browser-session',p.browserSessionRef)!==d.browserSessionHash||
      !await current(d.principal))return null;
   return p;
  }catch{return null;}
 }
 async function authConfigCurrent(d){
  const page=await sdk.authConfigs.list({toolkit:d.toolkit,limit:100,showDisabled:false},opts());
  // A sole enabled managed OAuth2 config is the provider's exact default;
  // if a session explicitly pins a config, it must be that same reviewed ID.
  if(!Array.isArray(page?.items)||page.nextCursor!=null&&page.nextCursor!==''||
     Number.isInteger(page.totalPages)&&page.totalPages>1||page.items.length!==1)return false;
  const pin=page.items[0];
  return pin?.id===d.authConfigId&&pin.toolkit?.slug===d.toolkit&&pin.status==='ENABLED'&&
    pin.isComposioManaged===true&&pin.authScheme==='OAUTH2'&&pin.isEnabledForToolRouter!==false;
 }
 async function scopedAccount(d,statuses){
  const options=opts(),p=await sdk.connectedAccounts.list({userIds:[d.owner],accountType:'PRIVATE',toolkitSlugs:[d.toolkit],
    authConfigIds:[d.authConfigId],statuses,limit:100},options);
  return !options.signal.aborted&&Array.isArray(p?.items)&&(p.nextCursor==null||p.nextCursor==='')&&
    !(Number.isInteger(p.totalPages)&&p.totalPages>1)&&p.items.length===1&&privateAccountRow(p.items[0],d,statuses);
 }
 async function noOpenAccount(d){
  const options=opts(),p=await sdk.connectedAccounts.list({userIds:[d.owner],accountType:'PRIVATE',toolkitSlugs:[d.toolkit],
    statuses:['ACTIVE','INITIATED','INITIALIZING'],limit:100},options);
  return !options.signal.aborted&&Array.isArray(p?.items)&&p.items.length===0&&
    (p.nextCursor==null||p.nextCursor==='')&&!(Number.isInteger(p.totalPages)&&p.totalPages>1);
 }
 async function fresh(d,status,{checkConfig=true}={}){
  if(!active(d)||!await current(d.principal))return null;
  const saved=await sessions.findOne({_id:d.owner},READ);
  if(!saved||saved.setupClaim||saved.sessionId!==d.sessionId)return null;
  const options=opts(),session=await sdk.use(d.sessionId,undefined,options);
  assertPrivateSession(session,d.owner,d.sessionId);
  if(session.config?.auth_configs?.[d.toolkit]!==undefined&&session.config.auth_configs[d.toolkit]!==d.authConfigId)return null;
  if(checkConfig&&!await authConfigCurrent(d))return null;
  const proof=await resolveVerifiedConnection({sdk,session,owner:d.owner,toolkit:d.toolkit,signal:options.signal});
  const expectedState=status==='disconnected'?proof.status==='disconnected'&&proof.accountId===d.previousAccountId:
    status==='pending'?(proof.status==='pending'&&proof.accountId===d.expectedAccountId||
      proof.status==='disconnected'&&proof.accountId===d.previousAccountId):proof.status==='connected'&&proof.accountId===d.expectedAccountId;
  if(options.signal.aborted||!expectedState||proof.owner!==d.owner||proof.sessionId!==d.sessionId||
     proof.toolkit!==d.toolkit||proof.sessionPolicyFingerprint!==d.sessionPolicyFingerprint)return null;
  if(status==='disconnected'){if(!await noOpenAccount(d))return null;}
  else if(!await scopedAccount(d,status==='pending'?['INITIATED','INITIALIZING']:['ACTIVE']))return null;
  const finalSaved=await sessions.findOne({_id:d.owner},READ);
  return finalSaved?.sessionId===d.sessionId&&!finalSaved.setupClaim&&await current(d.principal)&&active(d)?{session,proof}:null;
 }
 // Calendar may be configured but must not be advertised or linked until
 // actual provider metadata proves these exact known reads and version.
 // Coalesce concurrent catalogue refreshes; dispatch checks are fresh.
 let calendarReceipt=null,calendarInFlight=null,calendarGeneration=0;
 async function calendarReady({fresh=false}={}){
  if(typeof sdk.tools?.getRawComposioToolBySlug!=='function'||typeof sdk.tools?.execute!=='function')return false;
  if(!fresh&&calendarReceipt&&calendarReceipt.expiresAt>now())return calendarReceipt.ok;
  if(calendarInFlight&&!fresh)return calendarInFlight;
  const check=async()=>{
   const options=opts();
   try{
    const [auth,...metadata]=await Promise.all([authConfigCurrent({toolkit:'googlecalendar',authConfigId:config.pins.googlecalendar}),
      ...GOOGLE_CALENDAR_READ_TOOLS.map(tool=>sdk.tools.getRawComposioToolBySlug(tool,undefined,options))]);
    return auth===true&&!options.signal.aborted&&metadata.every((row,i)=>!!verifiedReadContract({tool:GOOGLE_CALENDAR_READ_TOOLS[i],metadata:row}));
   }catch{return false;}
  };
  const generation=++calendarGeneration,activeCheck=check();
  if(!fresh)calendarInFlight=activeCheck;
  try{
   const ok=await activeCheck;
   if(generation===calendarGeneration)calendarReceipt={ok,expiresAt:now()+(ok?30000:10000)};
   return ok;
  }finally{if(calendarInFlight===activeCheck)calendarInFlight=null;}
 }
 async function availableToolkits({includeCalendar=true}={}){
  const configured=Object.keys(config.pins);
  if(!configured.includes('googlecalendar')||includeCalendar&&await calendarReady())return configured;
  return configured.filter(toolkit=>toolkit!=='googlecalendar');
 }
 async function start({principal,toolkit,clientRequestId,sessionId,sessionPolicyFingerprint,previousAccountId}={}){
  if(!config.linksEnabled||!validPrincipal(principal)||!Object.hasOwn(config.pins,toolkit)||!validUuid(clientRequestId)||!validId(sessionId)||
     typeof sessionPolicyFingerprint!=='string'||!HASH.test(sessionPolicyFingerprint)||previousAccountId!==undefined&&!validId(previousAccountId)||!await current(principal))return denied();
  if(toolkit==='googlecalendar'&&!await calendarReady({fresh:true}))return denied();
  const handle=token(),attemptId=randomUUID(),at=now();
  const d={_id:attemptId,attemptId,projectId,owner:principal.owner,principal:{...principal},toolkit,clientRequestId,
    authConfigId:config.pins[toolkit],sessionId,sessionPolicyFingerprint,...(previousAccountId&&{previousAccountId}),setupHash:mac('setup',handle),
    state:'prepared',revision:0,unresolved:true,createdAtMs:at,expiresAtMs:at+TTL};
  try{
   const prior=await attempts.findOne({projectId,owner:d.owner,clientRequestId},READ);
   if(prior)return samePrincipal(prior.principal,principal)?publicAttempt(prior):denied();
   const pending=await attempts.findOne({projectId,owner:d.owner,unresolved:true},READ);
   if(pending){
    if(pending.expiresAtMs>now()||!samePrincipal(pending.principal,principal))return {state:'busy'};
    let closed=false;
    if(['prepared','setup_bound'].includes(pending.state))closed=!!await change(pending,'not_run',{unresolved:false},{},false);
    // After completeAuth may have been dispatched, the expected toolkit's
    // terminal status cannot rule out activation of a different toolkit.
    else if(['link_intent','link_receipt','link_issued','callback_staged','callback_bound'].includes(pending.state)&&
      validId(pending.expectedAccountId)&&await current(principal))try{
     if(await scopedAccount(pending,['FAILED','EXPIRED','INACTIVE','REVOKED']))closed=!!await change(pending,'closed_verified',{unresolved:false},{},false);
    }catch{}
    if(!closed)return {state:'busy'};
   }
   if(!await fresh(d,'disconnected'))return denied();
   const r=await attempts.insertOne(d,WRITE);
   if(!r?.acknowledged||!await current(principal))return unknown();
   return {...publicAttempt(d),setupUrl:config.origin+READONLY_CONNECT_BASE+'/setup/'+handle};
  }catch{return {state:'busy'};}
 }
 async function lookupSetup(handle){
  if(!config.linksEnabled)return null;
  const d=await readSetup(handle);
  return active(d)&&d.state==='prepared'&&await current(d.principal)?
    {principal:Object.freeze({...d.principal}),attemptId:d.attemptId,expiresAtMs:d.expiresAtMs}:null;
 }
 async function setupGet(request,handle){
  if(!config.linksEnabled)return denied();
  const d=await readSetup(handle);
  if(!active(d)||!['prepared','setup_bound'].includes(d.state))return denied();
  const proof=await sameBrowser(d,request,'setup-get',{setupHandle:handle});
  if(!proof)return d.state==='prepared'?{state:'browser_auth_required'}:denied();
  const nonce=token(),next=await change(d,'setup_bound',{browserSessionHash:mac('browser-session',proof.browserSessionRef),setupNonceHash:mac('setup-nonce',nonce)});
  if(!next||!await sameBrowser(next,request,'setup-get',{setupHandle:handle}))return denied();
  return {state:'setup_bound',toolkit:d.toolkit,nonce,csrf:proof.csrfToken};
 }
 async function setupPost(request,handle,{nonce,csrf}={}){
  if(!config.linksEnabled)return denied();
  const d=await readSetup(handle);
  if(!active(d)||d.state!=='setup_bound'||!tokenValid(nonce)||!tokenValid(csrf)||mac('setup-nonce',nonce)!==d.setupNonceHash||
     !await sameBrowser(d,request,'setup-post',{setupHandle:handle,csrf}))return denied();
  let verified;try{verified=await fresh(d,'disconnected');}catch{}
  if(!verified)return denied();
  const intent=await change(d,'link_intent',{}, {setupNonceHash:''});
  if(!intent)return unknown();
  try{verified=await fresh(intent,'disconnected');}catch{verified=null;}
  if(!verified||intent.toolkit==='googlecalendar'&&!await calendarReady({fresh:true})||!await sameBrowser(intent,request,'setup-post',{setupHandle:handle,csrf})){
   await change(intent,'not_run',{unresolved:false},{},false);return denied();
  }
  let link;try{link=safeLink(await verified.session.authorize(intent.toolkit,{experimental:{accountType:'PRIVATE'}},opts()));}catch{return unknown();}
  if(!link)return unknown();
  const exactDoc=await change(intent,'link_receipt',{expectedAccountId:link.id});
  if(!exactDoc)return unknown();
  const browserContinuation=token();
  // The provider's exact pending private row and expected auth config are
  // confirmed BEFORE releasing a hosted OAuth URL to the browser.
  try{if(!await scopedAccount(exactDoc,['INITIATED','INITIALIZING']))return unknown();}catch{return unknown();}
  const ready=await change(exactDoc,'link_issued',{browserLinkHash:mac('link',browserContinuation)});
  if(!ready||!await sameBrowser(ready,request,'setup-post',{setupHandle:handle,csrf}))return unknown();
  return {state:'link_issued',redirectUrl:link.url,browserContinuation};
 }
 function encrypt(uri,digest,expires){
  const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',config.uriKey,iv);c.setAAD(Buffer.from(projectId+'\0'+digest+'\0'+expires));
  return {iv:iv.toString('base64url'),cipher:Buffer.concat([c.update(uri,'utf8'),c.final()]).toString('base64url'),tag:c.getAuthTag().toString('base64url')};
 }
 function decrypt(d,row){
  const c=createDecipheriv('aes-256-gcm',config.uriKey,Buffer.from(row.iv,'base64url'));
  c.setAAD(Buffer.from(projectId+'\0'+d.uriDigest+'\0'+d.uriExpiresAtMs));c.setAuthTag(Buffer.from(row.tag,'base64url'));
  const uri=Buffer.concat([c.update(Buffer.from(row.cipher,'base64url')),c.final()]).toString('utf8');
  if(!validUri(uri)||mac('uri',uri)!==d.uriDigest)throw Error('Invalid callback');
  return uri;
 }
 async function stageCallback(request,uri){
  if(!validUri(uri))return denied();
  // Lax cookie is correlation only. Staging accepts a cross-site top-level
  // OAuth redirect but performs no activation; the later same-origin POST
  // requires the independent purpose-bound authenticated browser session.
  const d=await readLink(request);
  if(!active(d)||d.state!=='link_issued'||!validId(d.expectedAccountId)||!await current(d.principal))return denied();
  const continuation=token(),uriDigest=mac('uri',uri),uriExpiresAtMs=Math.min(d.expiresAtMs,now()+URI_TTL);
  try{
   const inserted=await callbacks.insertOne({_id:d.attemptId,projectId,uriDigest,uriExpiresAtMs,purgeAt:new Date(uriExpiresAtMs),...encrypt(uri,uriDigest,uriExpiresAtMs)},WRITE);
   if(!inserted?.acknowledged)return denied();
   const next=await change(d,'callback_staged',{uriDigest,uriExpiresAtMs,callbackHash:mac('callback',continuation)});
   return next?{state:'staged',continuation}:denied();
  }catch{return denied();}
 }
 async function callbackDoc(request,handle){
  const d=await readLink(request);
  return active(d)&&tokenValid(handle)&&mac('callback',handle)===d.callbackHash&&d.uriExpiresAtMs>now()?d:null;
 }
 async function callbackGet(request,handle){
  const d=await callbackDoc(request,handle);
  if(!d||!['callback_staged','callback_bound'].includes(d.state))return denied();
  const p=await sameBrowser(d,request,'callback-get');
  if(!p)return denied();
  const nonce=token(),next=await change(d,'callback_bound',{callbackNonceHash:mac('callback-nonce',nonce)});
  return next&&await sameBrowser(next,request,'callback-get')?{state:'callback_bound',toolkit:d.toolkit,nonce,csrf:p.csrfToken}:denied();
 }
 async function confirm(request,handle,{nonce,csrf}={}){
  const d=await callbackDoc(request,handle);
  if(!d||d.state!=='callback_bound'||!tokenValid(nonce)||!tokenValid(csrf)||mac('callback-nonce',nonce)!==d.callbackNonceHash||
     !await sameBrowser(d,request,'callback-post',{csrf}))return denied();
  let uri;try{
   const row=await callbacks.findOne({_id:d.attemptId,projectId,uriDigest:d.uriDigest,uriExpiresAtMs:{$gt:now()}},READ);
   if(!row||row.uriExpiresAtMs!==d.uriExpiresAtMs)return denied();uri=decrypt(d,row);if(!await fresh(d,'pending'))return denied();
  }catch{return denied();}
  const intent=await change(d,'redeem_intent',{}, {callbackNonceHash:''});
  if(!intent)return unknown();
  try{const cleared=await callbacks.deleteOne({_id:d.attemptId,projectId,uriDigest:d.uriDigest},WRITE);if(!cleared?.acknowledged||cleared.deletedCount!==1)return unknown();}catch{return unknown();}
  try{if(!await fresh(intent,'pending')||!await sameBrowser(intent,request,'callback-post',{csrf})||intent.uriExpiresAtMs<=now())return unknown();}catch{return unknown();}
  let receipt;try{receipt=await sdk.connectedAccounts.completeAuth({userId:intent.owner,sessionUri:uri},opts());}catch{return unknown();}
  if(!active(intent)||!exact(receipt,['connectedAccountId','toolkitSlug'])||receipt.connectedAccountId!==intent.expectedAccountId||receipt.toolkitSlug!==intent.toolkit){
   await change(intent,'quarantined',{}, {},false);return unknown();
  }
  try{
   const final=await fresh(intent,'connected');
   if(!final||!await sameBrowser(intent,request,'callback-post',{csrf}))return unknown();
   const done=await change(intent,'verified_active',{unresolved:false,verifiedConnectionRevision:final.proof.connectionRevision},{});
   return done&&await current(intent.principal)?publicAttempt(done):unknown();
  }catch{return unknown();}
 }
 async function status({principal,attemptId}={}){
  if(!validPrincipal(principal)||!validUuid(attemptId)||!await current(principal))return denied();
  let d=await read(attemptId);
  if(!d||!samePrincipal(d.principal,principal)||!await current(principal))return denied();
  if(d.unresolved===true&&d.expiresAtMs<=now()&&['prepared','setup_bound'].includes(d.state))d=await change(d,'not_run',{unresolved:false},{},false)??d;
  return publicAttempt(d);
 }
 const value=Object.freeze({config,availableToolkits,start,lookupSetup,setupGet,setupPost,stageCallback,callbackGet,confirm,status});
 brands.add(value);return value;
}
