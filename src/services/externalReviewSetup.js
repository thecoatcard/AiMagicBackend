import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {isIndependentReviewAuthority} from './composioReviewEnrollment.js';
import {REVIEW_HEADERS} from './composioActionReviewProof.js';

// Unmounted production-shaped continuation protocol. Only separately injected
// local-fixture trust can instantiate it. Never use ordinary app auth, email,
// a provider callback, or this helper as an independent enrollment authority.
export const EXTERNAL_REVIEW_SETUP_PATH='/v2/composio/review-setup';
const TTL=5*60_000;
const setupBrands=new WeakSet();
const deny=()=>Object.assign(Error('Independent setup could not be verified.'),{code:'ACTION_REVIEW_SESSION_REQUIRED'});
const unavailable=()=>Object.assign(Error('Independent setup is unavailable.'),{code:'ACTION_SECURITY_UNAVAILABLE'});
const exact=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const cid=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const token=()=>randomBytes(32).toString('base64url');
const isToken=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{43}$/.test(v)&&Buffer.from(v,'base64url').toString('base64url')===v;
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const b64=v=>hex(v)?Buffer.from(v,'hex').toString('base64url'):null;
const from64=v=>isToken(v)?Buffer.from(v,'base64url').toString('hex'):null;
const live=(r,now)=>r?.expiresAt instanceof Date&&r.expiresAt.getTime()>now;
const primary={readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000};
const majority={writeConcern:{w:'majority'},timeoutMS:5000};
const principalKeys=['owner','accountId','installationId','sessionEpoch','product'];
function validPrincipal(p){return exact(p,principalKeys)&&cid(p.accountId)&&p.owner==='aimagic_'+p.accountId&&id(p.installationId)&&p.sessionEpoch===p.installationId&&p.product==='flow';}
const samePrincipal=(a,b)=>validPrincipal(a)&&validPrincipal(b)&&principalKeys.every(k=>a[k]===b[k]);
const sourceKeys=['kind','sourceRef','sourceRevision'];
function validSource(s){return exact(s,sourceKeys)&&['connection','action','review_setup'].includes(s.kind)&&id(s.sourceRef)&&Number.isSafeInteger(s.sourceRevision)&&s.sourceRevision>=0;}
const sameSource=(a,b)=>validSource(a)&&validSource(b)&&sourceKeys.every(k=>a[k]===b[k]);
function cookie(request){
 const value=request.headers?.cookie;if(typeof value!=='string'||value.length>8192)return null;
 const name='__Host-aimagic-review=',matches=value.split(';').map(x=>x.trim()).filter(x=>x.startsWith(name));
 if(matches.length!==1)return null;const raw=matches[0].slice(name.length);return isToken(raw)?raw:null;
}
function browserRequest(request,origin,post){
 const h=request?.headers??{},site=h['sec-fetch-site'];
 return request?.protocol==='https'&&h.host===new URL(origin).host&&!h.authorization&&!Object.keys(request.query??{}).length&&
  !['forwarded','x-forwarded-host','x-forwarded-proto'].some(k=>Object.hasOwn(h,k))&&
  (post?request.method==='POST'&&h.origin===origin:request.method==='GET')&&(!h.origin||h.origin===origin)&&
  (!site||site==='same-origin'||!post&&site==='none');
}
function nativeRequest(request){const h=request?.headers??{};return request?.protocol==='https'&&typeof h.authorization==='string'&&/^Bearer [^\s]+$/.test(h.authorization)&&!h.cookie&&!Object.keys(request.query??{}).length&&!['forwarded','x-forwarded-host','x-forwarded-proto'].some(k=>Object.hasOwn(h,k));}

// Holder rows are preprovisioned by a separate audited identity authority.
// Never create or adopt a holder from a native account, browser input or email.
export async function createExternalReviewSetup({db,client,trust,authority,reviewStore,reviewSessionKey,continuationKey,authorizeNative,reauthorizeInstallation,resolveSource,now=Date.now}={}){
 const d=trust?.descriptor,scope=reviewStore?.scope;
 let origin;
 try{origin=new URL(d.reviewOrigin);}catch{throw unavailable();}
 if(!db||db.client!==client||typeof client?.startSession!=='function'||!d||!Object.isFrozen(d)||!Object.isFrozen(trust)||d.v!==1||d.realm!=='local-fixture'||trust.isCurrent?.()!==true||
    !Number.isSafeInteger(d.issuedAtMs)||!Number.isSafeInteger(d.expiresAtMs)||d.issuedAtMs>now()||d.expiresAtMs<=now()||d.expiresAtMs-d.issuedAtMs>24*60*60_000||
    origin.protocol!=='https:'||origin.origin!==d.reviewOrigin||!origin.hostname.endsWith('.invalid')||origin.port||origin.hostname!==d.rpId||
    !scope||scope.reviewOrigin!==d.reviewOrigin||scope.reviewRpId!==d.rpId||db.databaseName!=='aimagic_stage_'+scope.reviewStageId||
    !isIndependentReviewAuthority(authority)||authority.issuer!==d.authorityIssuer||authority.audience!==d.authorityAudience||
    authority.publicKeyFingerprint!==d.authorityKeySha256||authority.issuer===d.reviewOrigin||
    !Buffer.isBuffer(reviewSessionKey)||reviewSessionKey.length!==32||!Buffer.isBuffer(continuationKey)||continuationKey.length!==32||reviewSessionKey.equals(continuationKey)||
    typeof authorizeNative!=='function'||typeof reauthorizeInstallation!=='function'||typeof resolveSource!=='function'||
    !['authorize','reviewSessionReference','validateReviewSession','validateApprovedReviewSession'].every(k=>typeof reviewStore[k]==='function'))throw unavailable();
 const current=()=>trust.isCurrent()===true&&Number.isSafeInteger(now())&&now()<d.expiresAtMs;
 const check=()=>{if(!current())throw unavailable();};
 const options=client.options;if(options?.directConnection!==true||!options.replicaSet||options.hosts?.length!==1||options.hosts[0].host!=='127.0.0.1')throw unavailable();
 const hello=await db.command({hello:1},{readPreference:'primary',timeoutMS:5000});
 if(hello.setName!==options.replicaSet||hello.isWritablePrimary!==true||!Number.isFinite(hello.logicalSessionTimeoutMinutes))throw unavailable();
 const marker=await db.collection('aimagic_staging_identity').findOne({_id:'external-review-setup-v1'},primary);
 if(marker?.purpose!=='synthetic-only'||marker.projectId!==d.projectId||marker.stageId!==scope.reviewStageId)throw unavailable();
 check();
 const holderKey=Buffer.from(reviewSessionKey),key=Buffer.from(continuationKey);
 const subjectDigest=(issuer,subject)=>createHmac('sha256',holderKey).update(JSON.stringify([scope.reviewStageId,d.reviewOrigin,d.rpId,'authority-subject-v1',[issuer,subject]])).digest('hex');
 const mac=(purpose,value)=>createHmac('sha256',key).update(JSON.stringify([d.realm,d.projectId,d.reviewOrigin,scope.reviewStageId,purpose,value])).digest('hex');
 const holders=db.collection('composio_external_review_holders'),identities=db.collection('composio_review_identities'),intents=db.collection('composio_external_review_setup');
 await intents.createIndex({expiresAt:1},{expireAfterSeconds:0,name:'external_review_setup_expiry'});
 await intents.createIndex({sourceBinding:1},{unique:true,name:'external_review_setup_source_once'});
 check();
 async function tx(fn){check();const session=client.startSession();try{return await session.withTransaction(async()=>{check();const result=await fn(session);check();return result;},{readPreference:'primary',readConcern:{level:'snapshot'},writeConcern:{w:'majority'},maxCommitTimeMS:5000});}finally{await session.endSession();}}
 async function holder(accountId,{dbSession,requireIdentity=true}={}){
  check();if(!cid(accountId))throw deny();const opt=dbSession?{session:dbSession}:primary;
  const row=await holders.findOne({_id:accountId,...scope,status:'active',issuer:authority.issuer,verification:'independent-holder-v1'},opt);
  if(!row||!hex(row.subjectDigest)||!hex(row.proofDigest)||!(row.verifiedAt instanceof Date)||!Number.isFinite(row.verifiedAt.getTime())||row.verifiedAt.getTime()<0||row.verifiedAt.getTime()>now())throw deny();
  if(requireIdentity){const actual=await identities.findOne({_id:accountId,...scope},opt);if(!actual||actual.issuer!==row.issuer||!equal(actual.subjectDigest,row.subjectDigest))throw deny();}
  if(dbSession){const guard=await holders.updateOne({_id:accountId,...scope,status:'active',issuer:row.issuer,subjectDigest:row.subjectDigest,proofDigest:row.proofDigest},{$set:{reviewGuard:randomUUID()}},{session:dbSession});if(guard.matchedCount!==1)throw deny();}
  check();return row;
 }
 async function nativeCurrent(p){check();if(!validPrincipal(p)||!samePrincipal(await reauthorizeInstallation(p),p))throw deny();check();return p;}
 async function sourceCurrent(p,s){check();if(!validSource(s)||!sameSource(await resolveSource(p,s),s))throw deny();check();return s;}
 async function verifyBootstrap({principal,proof,nonce,purpose}={}){
  // Pure precheck; the genuine review store must independently consume the
  // same signed proof and one-use flow during enrollment. Never returns a
  // credential/session or grants enrollment by itself.
  await nativeCurrent(principal);
  const claim=authority.consumeBootstrap({proof,nonce,purpose,origin:d.reviewOrigin,stageId:scope.reviewStageId,now:now()});
  if(claim.accountId!==principal.accountId)throw deny();
  const bound=await holder(principal.accountId,{requireIdentity:purpose==='recover'});
  if(!equal(bound.subjectDigest,subjectDigest(claim.issuer,claim.subject)))throw deny();
  await nativeCurrent(principal);const finalBound=await holder(principal.accountId,{requireIdentity:purpose==='recover'});if(!equal(finalBound.subjectDigest,bound.subjectDigest)||!equal(finalBound.proofDigest,bound.proofDigest))throw deny();check();if(now()>=claim.expiresAt)throw deny();return Object.freeze({verified:true,purpose,expiresAtMs:claim.expiresAt});
 }
 async function browserProof(request,p,{post=false,csrf,dbSession}={}){
  if(!browserRequest(request,d.reviewOrigin,post))throw deny();const raw=cookie(request);if(!raw)throw deny();
  const auth=await reviewStore.authorize(raw);
  if(auth?.accountId!==p.accountId)throw deny();
  const ref=reviewStore.reviewSessionReference(auth.browserSession),expected=b64(auth.csrf);
  if(!hex(ref)||!expected||post&&!equal(csrf,expected))throw deny();
  await holder(p.accountId,{dbSession});
  if(await reviewStore.validateReviewSession({session:auth.browserSession,accountId:p.accountId,csrf:auth.csrf,origin:d.reviewOrigin,dbSession})!==true)throw deny();
  check();return Object.freeze({principal:Object.freeze({...p}),browserSessionRef:b64(ref),csrfToken:expected});
 }
 // Exact A04 pre-link/callback authorizer. Session ref is a derived opaque
 // HMAC value, never the raw independent browser cookie.
 async function authorizeBrowser(request,{phase,principal,attemptId,setupHandle,csrf}={}){
  try{
   if(!['setup-get','setup-post','callback-get','callback-post'].includes(phase)||!id(attemptId)||
      (phase.startsWith('setup')&&!id(setupHandle)))return null;
   await nativeCurrent(principal);
   const post=phase.endsWith('post'),proof=await browserProof(request,principal,{post,csrf});
   await nativeCurrent(principal);const checked=await tx(s=>browserProof(request,principal,{post,csrf,dbSession:s}));
   await nativeCurrent(principal);const latest=await browserProof(request,principal,{post,csrf});
   return equal(proof.browserSessionRef,checked.browserSessionRef)&&equal(proof.csrfToken,checked.csrfToken)&&equal(proof.browserSessionRef,latest.browserSessionRef)&&equal(proof.csrfToken,latest.csrfToken)?latest:null;
  }catch{return null;}
 }
 async function beginNative(request,input){
  check();if(!nativeRequest(request)||!validSource(input))throw deny();
  const p=await authorizeNative(request);await nativeCurrent(p);await sourceCurrent(p,input);
  const ref=token(),expiresAtMs=Math.min(now()+TTL,d.expiresAtMs);if(expiresAtMs<=now())throw deny();
  await intents.insertOne({_id:mac('intent-v1',ref),sourceBinding:mac('source-v1',[principalKeys.map(k=>p[k]),sourceKeys.map(k=>input[k])]),principal:{...p},source:{...input},state:'OPEN',expiresAt:new Date(expiresAtMs)},majority);
  await nativeCurrent(p);await sourceCurrent(p,input);check();
  return Object.freeze({v:1,state:'setup_required',intentRef:ref,expiresAtMs});
 }
 async function readIntent(ref,state,dbSession){
  check();if(!isToken(ref))throw deny();const opt=dbSession?{session:dbSession}:primary;
  const r=await intents.findOne({_id:mac('intent-v1',ref),state},opt);
  if(!live(r,now())||!validPrincipal(r.principal)||!validSource(r.source))throw deny();return r;
 }
 async function beginBrowser(request,{intentRef,csrfToken}={}){
  const row=await readIntent(intentRef,'OPEN');
  await nativeCurrent(row.principal);await sourceCurrent(row.principal,row.source);
  const nonce=token();
  const proof=await tx(async s=>{
   const exactRow=await readIntent(intentRef,'OPEN',s);
   if(!samePrincipal(row.principal,exactRow.principal)||!sameSource(row.source,exactRow.source))throw deny();
   const browser=await browserProof(request,row.principal,{post:true,csrf:csrfToken,dbSession:s});
   await nativeCurrent(row.principal);await sourceCurrent(row.principal,row.source);
   const changed=await intents.updateOne({_id:row._id,state:'OPEN',expiresAt:{$gt:new Date(now())}},{$set:{state:'READY',browserSessionRef:browser.browserSessionRef,nonceDigest:mac('nonce-v1',nonce)}},{session:s});
   if(changed.modifiedCount!==1)throw deny();return browser;
  });
  await nativeCurrent(row.principal);await sourceCurrent(row.principal,row.source);
  const latest=await browserProof(request,row.principal,{post:true,csrf:csrfToken});
  if(!equal(proof.browserSessionRef,latest.browserSessionRef)||!live(row,now()))throw deny();
  await nativeCurrent(row.principal);await sourceCurrent(row.principal,row.source);check();if(!live(row,now()))throw deny();
  return Object.freeze({v:1,nonce,expiresAtMs:row.expiresAt.getTime()});
 }
 async function redeem(request,{intentRef,nonce,csrfToken}={}){
  if(!isToken(nonce))throw deny();
  const row=await readIntent(intentRef,'READY');
  if(!equal(row.nonceDigest,mac('nonce-v1',nonce)))throw deny();
  await nativeCurrent(row.principal);await sourceCurrent(row.principal,row.source);
  const proof=await tx(async s=>{
   const exactRow=await readIntent(intentRef,'READY',s);
   if(!samePrincipal(row.principal,exactRow.principal)||!sameSource(row.source,exactRow.source)||!equal(row.nonceDigest,exactRow.nonceDigest))throw deny();
   const browser=await browserProof(request,row.principal,{post:true,csrf:csrfToken,dbSession:s});
   if(!equal(browser.browserSessionRef,row.browserSessionRef))throw deny();
   await nativeCurrent(row.principal);await sourceCurrent(row.principal,row.source);
   const changed=await intents.updateOne({_id:row._id,state:'READY',browserSessionRef:browser.browserSessionRef,nonceDigest:row.nonceDigest,expiresAt:{$gt:new Date(now())}},{$set:{state:'CONSUMED'},$unset:{nonceDigest:''}},{session:s});
   if(changed.modifiedCount!==1)throw deny();return browser;
  });
  await nativeCurrent(row.principal);await sourceCurrent(row.principal,row.source);
  const latest=await browserProof(request,row.principal,{post:true,csrf:csrfToken});
  if(!equal(proof.browserSessionRef,latest.browserSessionRef)||!live(row,now()))throw deny();
  await nativeCurrent(row.principal);await sourceCurrent(row.principal,row.source);check();if(!live(row,now()))throw deny();
  // Server-side resumption proof only. The route below returns status, never
  // the principal, source ID, browser session ref or any action data.
  return Object.freeze({v:1,state:'verified',principal:proof.principal,source:Object.freeze({...row.source}),browserSessionRef:proof.browserSessionRef});
 }
 const setup=Object.freeze({reviewOrigin:d.reviewOrigin,verifyBootstrap,authorizeBrowser,beginNative,beginBrowser,redeem});setupBrands.add(setup);return setup;
}

const neutralPage='<!doctype html><html lang="en"><meta charset="utf-8"><title>AiMagic secure setup</title><h1>Independent secure setup</h1><p>Sign in using your independently enrolled passkey, then return here. No connected action is approved or executed during setup.</p><a href="/v2/composio/review-auth">Independent review sign-in or setup</a><p><button id="begin" type="button">Verify current session</button> <button id="continue" type="button" disabled>Continue</button></p><p id="status" role="status"></p><script src="'+EXTERNAL_REVIEW_SETUP_PATH+'/script.js" defer></script></html>';
const script="'use strict';(()=>{const status=document.getElementById('status'),begin=document.getElementById('begin'),next=document.getElementById('continue');let nonce=null,csrf=null;const hexTo64=x=>btoa(String.fromCharCode(...x.match(/../g).map(h=>parseInt(h,16)))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');const post=async(path,body)=>{const r=await fetch(location.pathname+path,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw Error();return r.json();};begin.onclick=async()=>{begin.disabled=true;try{const r=await fetch('/v2/composio/review-auth/session',{credentials:'same-origin',cache:'no-store'});if(!r.ok)throw Error();const session=await r.json();if(!/^[a-f0-9]{64}$/.test(session.csrf))throw Error();csrf=hexTo64(session.csrf);const ready=await post('/begin',{csrfToken:csrf});nonce=ready.nonce;next.disabled=false;status.textContent='Session verified. Continue to the same request.';}catch{status.textContent='Secure setup is unavailable. Sign in independently and return to the original request.';}};next.onclick=async()=>{next.disabled=true;try{await post('/continue',{nonce,csrfToken:csrf});status.textContent='Setup verified. Return to AiMagic. No action was executed.';}catch{status.textContent='Setup could not be confirmed. Check the original request.';}finally{nonce=csrf=null;}};})();";

// Explicitly unmounted route plugin. No automatic redirect, external IdP
// token exchange, callback/provider dispatch, or setup authority granted here.
export async function externalReviewSetupRoutes(fastify,{setup}={}){
 const denyReply=reply=>reply.code(403).send({state:'unavailable'});
 fastify.addHook('preHandler',async(_request,reply)=>{for(const [k,v] of Object.entries(REVIEW_HEADERS))reply.header(k,v);reply.header('Content-Security-Policy',"default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");if(!setupBrands.has(setup))return reply.code(503).send({state:'unavailable'});});
 fastify.get(EXTERNAL_REVIEW_SETUP_PATH+'/script.js',async(request,reply)=>browserRequest(request,setup.reviewOrigin,false)?reply.type('application/javascript; charset=utf-8').send(script):denyReply(reply));
 fastify.get(EXTERNAL_REVIEW_SETUP_PATH+'/:intentRef',async(request,reply)=>browserRequest(request,setup.reviewOrigin,false)&&isToken(request.params.intentRef)?reply.type('text/html; charset=utf-8').send(neutralPage):denyReply(reply));
 fastify.post(EXTERNAL_REVIEW_SETUP_PATH+'/:intentRef/begin',{bodyLimit:1024},async(request,reply)=>{try{if(!exact(request.body,['csrfToken']))return denyReply(reply);return reply.send(await setup.beginBrowser(request,{intentRef:request.params.intentRef,csrfToken:request.body.csrfToken}));}catch{return denyReply(reply);}});
 fastify.post(EXTERNAL_REVIEW_SETUP_PATH+'/:intentRef/continue',{bodyLimit:1024},async(request,reply)=>{try{if(!exact(request.body,['nonce','csrfToken']))return denyReply(reply);await setup.redeem(request,{intentRef:request.params.intentRef,nonce:request.body.nonce,csrfToken:request.body.csrfToken});return reply.send({state:'verified'});}catch{return denyReply(reply);}});
}
