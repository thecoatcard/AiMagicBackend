import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { hasMutationConnectionProof } from './composioConnectionProof.js';

const TTL=10*60_000;
const WRITE={writeConcern:{w:'majority'},timeoutMS:5000};
const READ={readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000};
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const TOOLKIT=/^[a-z][a-z0-9_-]{0,79}$/;
const ID=/^[A-Za-z0-9_-]{1,160}$/;
const HASH=/^[a-f0-9]{64}$/;
export const CONNECTION_CALLBACK_PATH='/v2/composio/connection/callback/';
export const CALLBACK_CORRELATION=/^[A-Za-z0-9_-]{43}$/;
export function exactCallbackOrigin(value){try{const u=new URL(value);return u.protocol==='https:'&&u.origin===value&&!u.username&&!u.password?u.origin:null;}catch{return null;}}
const TERMINAL=new Set(['verified_active','closed_verified','not_run']);
const SAFE_REASON=new Set(['provider_unconfirmed','provider_link_invalid','link_checkpoint_unconfirmed',
  'attempt_expired_before_dispatch','principal_unverified_before_dispatch','provider_binding_unverified_before_dispatch','callback_registration_unconfirmed','callback_unconfirmed','callback_account_mismatch','callback_proof_unverified','provider_closed_verified']);
const hmac=(secret,value)=>createHmac('sha256',secret).update(JSON.stringify(value)).digest('hex');

export function validConnectionPrincipal(p){
  return typeof p?.accountId==='string'&&/^[a-f0-9]{24}$/.test(p.accountId)&&
    p.owner==='aimagic_'+p.accountId&&typeof p.installationId==='string'&&ID.test(p.installationId)&&
    p.sessionEpoch===p.installationId&&['flow','coatcard','web'].includes(p.product);
}
const samePrincipal=(a,b)=>a?.owner===b?.owner&&a?.accountId===b?.accountId&&
  a?.installationId===b?.installationId&&a?.sessionEpoch===b?.sessionEpoch&&a?.product===b?.product;
const scopeKey=(p,toolkit)=>p.owner+':'+toolkit;
const sameProof=(p,toolkit,proof)=>proof?.owner===p.owner&&proof.toolkit===toolkit&&
  typeof proof.sessionId==='string'&&ID.test(proof.sessionId)&&HASH.test(proof.sessionPolicyFingerprint??'');
const safeLink=receipt=>{
  if(typeof receipt?.id!=='string'||!ID.test(receipt.id)||receipt.status!=='INITIATED'||
    typeof receipt.redirectUrl!=='string'||receipt.redirectUrl.length>4096)return null;
  try{
    const url=new URL(receipt.redirectUrl);
    // Documented hosted Connect Link origin. No custom/user redirect targets.
    if(url.origin!=='https://connect.composio.dev'||url.username||url.password||url.hash||url.search||!/^\/link\/[A-Za-z0-9_-]{1,200}\/?$/.test(url.pathname))return null;
    return {id:receipt.id,url:url.href};
  }catch{return null;}
};

/**
 * The callback correlation is an opaque lookup only, never browser authority.
 * Each durable registration precedes the single external link request.
 * The callback verifies an already-observed provider connection, never activates
 * a second provider account or retries an ambiguous link.
 */
export function createConnectionAttemptBroker({collection,secret,callbackOrigin,now=Date.now}){
  const origin=exactCallbackOrigin(callbackOrigin);
  if(!collection||!origin||!(typeof secret==='string'||Buffer.isBuffer(secret))||secret.length<16)throw Error('Attempt store unavailable');
  const correlationDigest=value=>hmac(secret,['connection-callback-correlation:v2',value]);
  const callbackUrl=value=>origin+CONNECTION_CALLBACK_PATH+value;
  const urlDigest=(doc,value)=>hmac(secret,['connection-callback-url:v2',doc.attemptId,doc.principal,doc.toolkit,doc.sessionId,doc.sessionPolicyFingerprint,doc.expiresAt.toISOString(),value]);
  const read=key=>collection.findOne({_id:key},READ);
  const ref=doc=>hmac(secret,['connection-attempt-ref:v1',doc.principal.owner,doc.attemptId]).slice(0,16);
  const view=doc=>{
    if(!doc)return {state:'not_found'};
    const state=['link_issued','callback_ready'].includes(doc.state)&&doc.expiresAt.getTime()<=now()?'expired_unconfirmed':doc.state;
    return {state,attemptId:doc.attemptId,claimRef:ref(doc),expiresAt:doc.expiresAt.toISOString(),
      ...(SAFE_REASON.has(doc.reason)&&{reason:doc.reason})};
  };
  const matches=(doc,p,id)=>doc?.attemptId===id&&samePrincipal(doc.principal,p);
  async function transition(doc,state,fields={},requireUnexpired=false){
    if(requireUnexpired&&doc.expiresAt.getTime()<=now())return null;
    const revision=randomUUID();
    const update={...fields,state,revision,updatedAt:new Date(now())};
    try{
      const r=await collection.updateOne({_id:doc._id,attemptId:doc.attemptId,revision:doc.revision,state:doc.state,
        principal:doc.principal,sessionId:doc.sessionId,sessionPolicyFingerprint:doc.sessionPolicyFingerprint,
        ...(doc.callbackCorrelationHash&&{callbackCorrelationHash:doc.callbackCorrelationHash}),
        ...(doc.callbackUrlHash&&{callbackUrlHash:doc.callbackUrlHash}),
        ...(requireUnexpired&&{expiresAt:{$gt:new Date(now())}})},{$set:update},WRITE);
      if(r?.acknowledged&&r.matchedCount===1)return {...doc,...update};
    }catch{/* Read back exact transition, never assume an ambiguous acknowledgement. */}
    const actual=await read(doc._id).catch(()=>null);
    return actual?.attemptId===doc.attemptId&&actual.revision===revision&&actual.state===state&&
      samePrincipal(actual.principal,doc.principal)&&actual.sessionId===doc.sessionId&&actual.sessionPolicyFingerprint===doc.sessionPolicyFingerprint&&
      actual.callbackCorrelationHash===doc.callbackCorrelationHash&&(!doc.callbackUrlHash||actual.callbackUrlHash===doc.callbackUrlHash)&&
      (!fields.callbackUrlHash||actual.callbackUrlHash===fields.callbackUrlHash)?actual:null;
  }
  async function claim(principal,toolkit,proof,clientRequestId){
    const key=scopeKey(principal,toolkit);
    const observed=await read(key);
    if(observed&&(!TERMINAL.has(observed.state)||observed.clientRequestId===clientRequestId)){
      return {existing:samePrincipal(observed.principal,principal)&&observed.clientRequestId===clientRequestId?view(observed):{state:'busy'}};
    }
    const attemptId=randomUUID(),correlation=randomBytes(32).toString('base64url'),revision=randomUUID(),time=new Date(now());
    // Copy only canonical authenticated fields, never arbitrary principal data.
    const scoped={owner:principal.owner,accountId:principal.accountId,installationId:principal.installationId,
      sessionEpoch:principal.sessionEpoch,product:principal.product};
    const doc={_id:key,principal:scoped,toolkit,attemptId,clientRequestId,revision,
      sessionId:proof.sessionId,sessionPolicyFingerprint:proof.sessionPolicyFingerprint,
      state:'claimed',callbackCorrelationHash:correlationDigest(correlation),
      createdAt:time,updatedAt:time,expiresAt:new Date(time.getTime()+TTL)};
    try{
      if(observed){
        await collection.replaceOne({_id:key,attemptId:observed.attemptId,state:observed.state,revision:observed.revision},doc,WRITE);
      }else await collection.insertOne(doc,WRITE);
    }catch{/* CAS contention/lost acknowledgement: only exact read-back can authorize dispatch. */}
    const actual=await read(key);
    if(actual?.attemptId===attemptId&&actual.revision===revision&&actual.state==='claimed'&&actual.callbackCorrelationHash===doc.callbackCorrelationHash&&samePrincipal(actual.principal,scoped))return {doc:actual,correlation};
    return {existing:actual&&samePrincipal(actual.principal,principal)&&actual.clientRequestId===clientRequestId?view(actual):{state:'busy'}};
  }
  // This hook must invoke fresh server-authoritative installation validation,
  // never a cached flag or untrusted caller boolean. For the callback host it
  // additionally proves the independently authenticated browser account.
  async function currentPrincipal(reauthorize,principal,{browser=false}={}){
    if(typeof reauthorize!=='function')return false;
    try{
      const live=await reauthorize();
      return validConnectionPrincipal(live?.principal??live)&&samePrincipal(live?.principal??live,principal)&&(!browser||live?.verifiedBrowserAccountId===principal.accountId);
    }catch{return false;}
  }
  async function beforeDispatch(doc,reauthorize,{browser=false}={}){
    if(doc.expiresAt.getTime()<=now())return 'attempt_expired_before_dispatch';
    if(!await currentPrincipal(reauthorize,doc.principal,{browser}))return 'principal_unverified_before_dispatch';
    // Awaiting fresh auth can itself span the expiry boundary. No additional
    // await occurs between this check and starting the external provider call.
    return doc.expiresAt.getTime()<=now()?'attempt_expired_before_dispatch':null;
  }
  async function settleNotRun(doc,reason,{linkAlreadyIssued=false}={}){
    // A callback not run cannot release the already-created provider link.
    // Only an unquestionably unstarted link can become terminal not_run.
    const row=await transition(doc,linkAlreadyIssued?'callback_not_run':'not_run',{reason});
    return row?view(row):{state:'unknown'};
  }
  function correlationMatches(doc,correlation){
    if(!doc||!CALLBACK_CORRELATION.test(correlation??'')||!HASH.test(doc.callbackCorrelationHash??'')||!HASH.test(doc.callbackUrlHash??''))return false;
    return timingSafeEqual(Buffer.from(correlationDigest(correlation),'hex'),Buffer.from(doc.callbackCorrelationHash,'hex'))&&
      timingSafeEqual(Buffer.from(urlDigest(doc,callbackUrl(correlation)),'hex'),Buffer.from(doc.callbackUrlHash,'hex'));
  }
  /** Server-only private target lookup. Never serialize this object to a browser. */
  async function callbackTarget(correlation){
    if(!CALLBACK_CORRELATION.test(correlation??''))return null;
    const rows=await collection.find({callbackCorrelationHash:correlationDigest(correlation)},READ).limit(2).toArray();
    const doc=rows.length===1?rows[0]:null;
    if(!correlationMatches(doc,correlation)||!validConnectionPrincipal(doc.principal)||!TOOLKIT.test(doc.toolkit)||!UUID.test(doc.attemptId)||!['callback_ready','callback_processing','verified_active','unknown','callback_not_run'].includes(doc.state))return null;
    return Object.freeze({principal:Object.freeze({...doc.principal}),toolkit:doc.toolkit,attemptId:doc.attemptId,state:view(doc).state});
  }
  // A provider can report ACTIVE before the independently authenticated
  // browser callback. That is not enough to authorize a newly linked account.
  async function allowsConnectedProof(proof){
    if(proof?.status!=='connected'||!/^aimagic_[a-f0-9]{24}$/.test(proof.owner??'')||!TOOLKIT.test(proof.toolkit??'')||
      !ID.test(proof.sessionId??'')||!ID.test(proof.accountId??'')||!HASH.test(proof.sessionPolicyFingerprint??''))return false;
    const doc=await read(proof.owner+':'+proof.toolkit).catch(()=>undefined);
    if(doc===undefined)return false;
    if(doc===null)return true; // existing verified connection, no attempt
    if(doc.state==='not_run'&&!doc.providerAccountId)return true;
    return doc.state==='verified_active'&&doc.principal?.owner===proof.owner&&doc.toolkit===proof.toolkit&&
      doc.sessionId===proof.sessionId&&doc.sessionPolicyFingerprint===proof.sessionPolicyFingerprint&&doc.providerAccountId===proof.accountId&&
      hasMutationConnectionProof(proof)&&doc.verifiedConnectionRevision===proof.connectionRevision;
  }
  async function start({principal,toolkit,proof,clientRequestId,registerCallback,verifyBeforeAuthorize,authorize,reauthorize}){
    if(!validConnectionPrincipal(principal)||!TOOLKIT.test(toolkit??'')||!UUID.test(clientRequestId??'')||
        !sameProof(principal,toolkit,proof)||typeof registerCallback!=='function'||typeof verifyBeforeAuthorize!=='function'||typeof authorize!=='function'||!await currentPrincipal(reauthorize,principal))return {state:'unverified'};
    if(proof.status==='connected')return {state:await allowsConnectedProof(proof)?'already_connected':'busy'};
    if(proof.status==='no-auth')return {state:'no_auth'};
    if(proof.status!=='disconnected')return {state:'unverified'};
    const allocation=await claim(principal,toolkit,proof,clientRequestId);
    if(!allocation.doc)return allocation.existing;
    const {doc,correlation}=allocation;
    // Register the immutable correlation and exact callback before issuing a
    // provider link. Registration cannot authorize any external provider call.
    let denied=await beforeDispatch(doc,reauthorize);
    if(denied)return settleNotRun(doc,denied);
    const expected=callbackUrl(correlation);
    let registered;
    try{registered=await registerCallback(Object.freeze({principal:Object.freeze({...doc.principal}),toolkit,
      attemptId:doc.attemptId,correlation,expiresAt:doc.expiresAt.toISOString(),sessionId:doc.sessionId,sessionPolicyFingerprint:doc.sessionPolicyFingerprint}));}
    catch{}
    if(registered!==expected)return settleNotRun(doc,'callback_registration_unconfirmed');
    denied=await beforeDispatch(doc,reauthorize);
    if(denied)return settleNotRun(doc,denied);
    const bound=await transition(doc,'callback_registered',{callbackUrlHash:urlDigest(doc,expected),callbackRegisteredAt:new Date(now())},true);
    if(!bound)return {state:'unknown'};
    // One winning durable registered attempt may cross the provider boundary.
    // A crash/lost acknowledgement never creates a second link.
    const started=await transition(bound,'link_requested',{},true);
    if(!started)return {state:'unknown'};
    denied=await beforeDispatch(started,reauthorize);
    if(denied)return settleNotRun(started,denied);
    let liveProof;
    try{liveProof=await verifyBeforeAuthorize(Object.freeze({principal:Object.freeze({...started.principal}),toolkit,
      sessionId:started.sessionId,sessionPolicyFingerprint:started.sessionPolicyFingerprint}));}catch{}
    if(!sameProof(principal,toolkit,liveProof)||liveProof.status!=='disconnected'||
      liveProof.sessionId!==started.sessionId||liveProof.sessionPolicyFingerprint!==started.sessionPolicyFingerprint)
      return settleNotRun(started,'provider_binding_unverified_before_dispatch');
    denied=await beforeDispatch(started,reauthorize);
    if(denied)return settleNotRun(started,denied);
    let link;
    try{link=safeLink(await authorize(Object.freeze({callbackUrl:expected})));}
    catch{
      const failed=await transition(started,'unknown',{reason:'provider_unconfirmed'});
      return failed?view(failed):{state:'unknown'};
    }
    if(!link){
      const failed=await transition(started,'unknown',{reason:'provider_link_invalid'});
      return failed?view(failed):{state:'unknown'};
    }
    const checkpoint=await transition(started,'link_issued',{providerAccountId:link.id,linkIssuedAt:new Date(now())});
    if(!checkpoint)return {state:'unknown',reason:'link_checkpoint_unconfirmed'};
    denied=await beforeDispatch(checkpoint,reauthorize);
    if(denied)return settleNotRun(checkpoint,denied,{linkAlreadyIssued:true});
    const ready=await transition(checkpoint,'callback_ready',{},true);
    if(!ready)return {state:'unknown'};
    denied=await beforeDispatch(ready,reauthorize);
    if(denied)return settleNotRun(ready,denied,{linkAlreadyIssued:true});
    // No raw callback correlation or callback URL in native response/store.
    return {...view(ready),redirectUrl:link.url};
  }
  async function status({principal,toolkit,attemptId}){
    if(!validConnectionPrincipal(principal)||!TOOLKIT.test(toolkit??'')||!UUID.test(attemptId??''))return {state:'not_found'};
    const doc=await read(scopeKey(principal,toolkit));
    return matches(doc,principal,attemptId)?view(doc):{state:'not_found'};
  }
  async function completeCallback({principal,toolkit,attemptId,correlation,verify,reauthorize}){
    if(!validConnectionPrincipal(principal)||!TOOLKIT.test(toolkit??'')||!UUID.test(attemptId??'')||
      typeof verify!=='function')return {state:'not_found'};
    const doc=await read(scopeKey(principal,toolkit));
    if(!matches(doc,principal,attemptId)||!correlationMatches(doc,correlation)||!ID.test(doc.providerAccountId??''))return {state:'not_found'};
    if(!await currentPrincipal(reauthorize,principal,{browser:true}))return {state:'not_found'};
    if(doc.state!=='callback_ready'||doc.expiresAt.getTime()<=now())return view(doc);
    // Consume once before the independent, read-only provider observation.
    // Do not call authorize/activate/redeem again: callback is post-connect.
    const claimed=await transition(doc,'callback_processing',{callbackConsumedAt:new Date(now())},true);
    if(!claimed)return status({principal,toolkit,attemptId});
    const denied=await beforeDispatch(claimed,reauthorize,{browser:true});
    if(denied)return settleNotRun(claimed,denied,{linkAlreadyIssued:true});
    const unknown=async reason=>{
      const row=await transition(claimed,'unknown',{reason});return row?view(row):{state:'unknown'};
    };
    const observedStart=now();
    let actual;
    try{actual=await verify(Object.freeze({principal:Object.freeze({...claimed.principal}),toolkit,expectedAccountId:claimed.providerAccountId,
      sessionId:claimed.sessionId,sessionPolicyFingerprint:claimed.sessionPolicyFingerprint}));}
    catch{return unknown('callback_proof_unverified');}
    if(!sameProof(principal,toolkit,actual)||!hasMutationConnectionProof(actual)||actual.accountId!==claimed.providerAccountId||
      actual.sessionId!==claimed.sessionId||actual.sessionPolicyFingerprint!==claimed.sessionPolicyFingerprint||
      actual.providerStatus!=='ACTIVE'||!Number.isSafeInteger(actual.observedAt)||actual.observedAt<observedStart||
      actual.observedAt>now()||now()-actual.observedAt>10_000)return unknown('callback_proof_unverified');
    if(await beforeDispatch(claimed,reauthorize,{browser:true})||actual.observedAt>now()||now()-actual.observedAt>10_000)
      return unknown('callback_unconfirmed');
    const final=await transition(claimed,'verified_active',{verifiedConnectionRevision:actual.connectionRevision,verifiedAt:new Date(now())},true);
    return final?view(final):{state:'unknown'};
  }
  // A provider-confirmed terminal link can be retired, but an expired local
  // timer or unknown outcome is never evidence that the provider did nothing.
  async function closeVerified({principal,toolkit,attemptId,resolveTerminal,reauthorize}){
    if(!validConnectionPrincipal(principal)||!TOOLKIT.test(toolkit??'')||!UUID.test(attemptId??'')||
      typeof resolveTerminal!=='function'||!await currentPrincipal(reauthorize,principal))return {state:'not_found'};
    const doc=await read(scopeKey(principal,toolkit));
    if(!matches(doc,principal,attemptId)||!['link_issued','callback_ready','callback_not_run','unknown'].includes(doc.state)||
      !doc.providerAccountId||!(doc.linkIssuedAt instanceof Date))return {state:'not_found'};
    const started=now();
    let proof;
    try{proof=await resolveTerminal({toolkit,expectedAccountId:doc.providerAccountId});}catch{return {state:'not_found'};}
    // Only a fresh independent provider observation of a positively terminal
    // exact link can release this fence. INACTIVE is reversible; stale rows or
    // local timer expiration prove nothing. No model/client proof accepted.
    const revision=Date.parse(proof?.connectionRevision??'');
    if(!sameProof(principal,toolkit,proof)||proof.status!=='disconnected'||
       !['FAILED','EXPIRED','REVOKED'].includes(proof.providerStatus)||proof.accountId!==doc.providerAccountId||
       proof.sessionId!==doc.sessionId||proof.sessionPolicyFingerprint!==doc.sessionPolicyFingerprint||
       !Number.isFinite(revision)||revision<=doc.linkIssuedAt.getTime()||
       !Number.isSafeInteger(proof.observedAt)||proof.observedAt<started||proof.observedAt>now()||
       now()-proof.observedAt>10_000||!await currentPrincipal(reauthorize,principal))return {state:'not_found'};
    if(proof.observedAt>now()||now()-proof.observedAt>10_000)return {state:'not_found'};
    const final=await transition(doc,'closed_verified',{reason:'provider_closed_verified'});
    return final?view(final):{state:'unknown'};
  }
  return Object.freeze({start,status,callbackTarget,completeCallback,closeVerified,allowsConnectedProof});
}
