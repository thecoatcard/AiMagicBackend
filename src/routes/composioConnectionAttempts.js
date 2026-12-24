import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { hasMutationConnectionProof } from './composioConnectionProof.js';

const TTL=10*60_000;
const WRITE={writeConcern:{w:'majority'},timeoutMS:5000};
const READ={readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000};
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const TOOLKIT=/^[a-z][a-z0-9_-]{0,79}$/;
const ID=/^[A-Za-z0-9_-]{1,160}$/;
const HASH=/^[a-f0-9]{64}$/;
const TERMINAL=new Set(['verified_active','closed_verified','not_run']);
const SAFE_REASON=new Set(['provider_unconfirmed','provider_link_invalid','link_checkpoint_unconfirmed',
  'attempt_expired_before_dispatch','principal_unverified_before_dispatch','callback_registration_unconfirmed','callback_unconfirmed','callback_account_mismatch','callback_proof_unverified','provider_closed_verified']);
const hmac=(secret,value)=>createHmac('sha256',secret).update(JSON.stringify(value)).digest('hex');

export function validConnectionPrincipal(p){
  return typeof p?.accountId==='string'&&/^[a-f0-9]{24}$/.test(p.accountId)&&
    p.owner==='aimagic_'+p.accountId&&typeof p.installationId==='string'&&ID.test(p.installationId)&&
    typeof p.sessionEpoch==='string'&&ID.test(p.sessionEpoch)&&['flow','coatcard','web'].includes(p.product);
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
    if(url.protocol!=='https:'||url.hostname!=='connect.composio.dev'||url.port||url.username||url.password)return null;
    return {id:receipt.id,url:url.href};
  }catch{return null;}
};

/**
 * Durable local broker. Its callback function is a server-only contract, NOT
 * an HTTP callback verifier: caller must independently authenticate browser
 * owner and consent, bind the exact attempt/install/session, and redeem the
 * provider secret URI itself. Until that contract is integrated and approved,
 * no production route may instantiate this broker to create real OAuth links.
 */
export function createConnectionAttemptBroker({collection,secret,now=Date.now}){
  if(!collection||!(typeof secret==='string'||Buffer.isBuffer(secret))||secret.length<16)throw Error('Attempt store unavailable');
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
        ...(requireUnexpired&&{expiresAt:{$gt:new Date(now())}})},{$set:update},WRITE);
      if(r?.acknowledged&&r.matchedCount===1)return {...doc,...update};
    }catch{/* Read back exact transition, never assume an ambiguous acknowledgement. */}
    const actual=await read(doc._id).catch(()=>null);
    return actual?.attemptId===doc.attemptId&&actual.revision===revision&&actual.state===state&&
      samePrincipal(actual.principal,doc.principal)&&actual.sessionId===doc.sessionId&&actual.sessionPolicyFingerprint===doc.sessionPolicyFingerprint?actual:null;
  }
  async function claim(principal,toolkit,proof,clientRequestId){
    const key=scopeKey(principal,toolkit);
    const observed=await read(key);
    if(observed&&(!TERMINAL.has(observed.state)||observed.clientRequestId===clientRequestId)){
      return {existing:samePrincipal(observed.principal,principal)&&observed.clientRequestId===clientRequestId?view(observed):{state:'busy'}};
    }
    const attemptId=randomUUID(),nonce=randomBytes(32).toString('base64url'),revision=randomUUID(),time=new Date(now());
    // Copy only canonical authenticated fields, never arbitrary principal data.
    const scoped={owner:principal.owner,accountId:principal.accountId,installationId:principal.installationId,
      sessionEpoch:principal.sessionEpoch,product:principal.product};
    const doc={_id:key,principal:scoped,toolkit,attemptId,clientRequestId,revision,
      sessionId:proof.sessionId,sessionPolicyFingerprint:proof.sessionPolicyFingerprint,
      state:'claimed',nonceHash:hmac(secret,['connection-attempt-nonce:v1',attemptId,nonce]),
      createdAt:time,updatedAt:time,expiresAt:new Date(time.getTime()+TTL)};
    try{
      if(observed){
        await collection.replaceOne({_id:key,attemptId:observed.attemptId,state:observed.state,revision:observed.revision},doc,WRITE);
      }else await collection.insertOne(doc,WRITE);
    }catch{/* CAS contention/lost acknowledgement: only exact read-back can authorize dispatch. */}
    const actual=await read(key);
    if(actual?.attemptId===attemptId&&actual.revision===revision&&actual.state==='claimed')return {doc:actual,nonce};
    return {existing:actual&&samePrincipal(actual.principal,principal)&&actual.clientRequestId===clientRequestId?view(actual):{state:'busy'}};
  }
  // This hook must invoke fresh server-authoritative installation validation,
  // never a cached flag or untrusted caller boolean. For the callback host it
  // additionally proves the independently authenticated browser account.
  async function currentPrincipal(reauthorize,principal,{browser=false}={}){
    if(typeof reauthorize!=='function')return false;
    try{
      const live=await reauthorize();
      return samePrincipal(live?.principal??live,principal)&&(!browser||live?.verifiedBrowserAccountId===principal.accountId);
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
  async function start({principal,toolkit,proof,clientRequestId,authorize,reauthorize}){
    if(!validConnectionPrincipal(principal)||!TOOLKIT.test(toolkit??'')||!UUID.test(clientRequestId??'')||
        !sameProof(principal,toolkit,proof)||typeof authorize!=='function'||!await currentPrincipal(reauthorize,principal))return {state:'unverified'};
    if(proof.status==='connected')return {state:'already_connected'};
    if(proof.status==='no-auth')return {state:'no_auth'};
    if(proof.status!=='disconnected')return {state:'unverified'};
    const allocation=await claim(principal,toolkit,proof,clientRequestId);
    if(!allocation.doc)return allocation.existing;
    // A single winning durable claim can cross this provider boundary. No
    // retry, including after process restart, from claimed/link_requested.
    if(allocation.doc.expiresAt.getTime()<=now())return settleNotRun(allocation.doc,'attempt_expired_before_dispatch');
    const started=await transition(allocation.doc,'link_requested',{},true);
    if(!started)return {state:'unknown'};
    const denied=await beforeDispatch(started,reauthorize);
    if(denied||started.expiresAt.getTime()<=now())return settleNotRun(started,denied??'attempt_expired_before_dispatch');
    let link;
    try{link=safeLink(await authorize());}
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
    // The caller must not persist/log the URL or nonce; only the winning
    // request gets them. Lost responses resume status, never create a new link.
    return {...view(checkpoint),redirectUrl:link.url,callbackNonce:allocation.nonce};
  }
  async function status({principal,toolkit,attemptId}){
    if(!validConnectionPrincipal(principal)||!TOOLKIT.test(toolkit??'')||!UUID.test(attemptId??''))return {state:'not_found'};
    const doc=await read(scopeKey(principal,toolkit));
    return matches(doc,principal,attemptId)?view(doc):{state:'not_found'};
  }
  // Trusted callback host registration is itself acknowledged durably before
  // exposing the URL to the browser. A failed/uncertain registration fences it.
  async function confirmHandoff({principal,toolkit,attemptId,nonce,registered,reauthorize}){
    if(!validConnectionPrincipal(principal)||!TOOLKIT.test(toolkit??'')||!UUID.test(attemptId??'')||
       typeof nonce!=='string'||nonce.length>128||typeof registered!=='boolean')return {state:'not_found'};
    const doc=await read(scopeKey(principal,toolkit));
    if(!matches(doc,principal,attemptId)||!HASH.test(doc.nonceHash??''))return {state:'not_found'};
    const digest=hmac(secret,['connection-attempt-nonce:v1',attemptId,nonce]);
    if(!timingSafeEqual(Buffer.from(digest,'hex'),Buffer.from(doc.nonceHash,'hex')))return {state:'not_found'};
    if(doc.state!=='link_issued')return view(doc);
    if(!registered){const failed=await transition(doc,'unknown',{reason:'callback_registration_unconfirmed'});return failed?view(failed):{state:'unknown'};}
    const reason=await beforeDispatch(doc,reauthorize);
    if(reason)return settleNotRun(doc,reason,{linkAlreadyIssued:true});
    const next=await transition(doc,'callback_ready',{callbackRegisteredAt:new Date(now())},true);
    if(!next)return {state:'unknown'};
    const denied=await beforeDispatch(next,reauthorize);
    return denied?settleNotRun(next,denied,{linkAlreadyIssued:true}):view(next);
  }
  async function completeCallback({principal,toolkit,attemptId,nonce,proof,activate,verify,reauthorize}){
    if(!validConnectionPrincipal(principal)||!TOOLKIT.test(toolkit??'')||!UUID.test(attemptId??'')||
      !sameProof(principal,toolkit,proof)||typeof nonce!=='string'||nonce.length>128||
      typeof activate!=='function'||typeof verify!=='function')return {state:'not_found'};
    const doc=await read(scopeKey(principal,toolkit));
    if(!matches(doc,principal,attemptId)||doc.sessionId!==proof.sessionId||
      doc.sessionPolicyFingerprint!==proof.sessionPolicyFingerprint||!HASH.test(doc.nonceHash??''))return {state:'not_found'};
    const digest=hmac(secret,['connection-attempt-nonce:v1',attemptId,nonce]);
    if(!timingSafeEqual(Buffer.from(digest,'hex'),Buffer.from(doc.nonceHash,'hex')))return {state:'not_found'};
    if(doc.state!=='callback_ready'||doc.expiresAt.getTime()<=now())return view(doc);
    // Consume callback once *before* a potentially mutating provider redemption.
    if(!await currentPrincipal(reauthorize,principal,{browser:true}))return {state:'not_found'};
    const claimed=await transition(doc,'callback_processing',{callbackConsumedAt:new Date(now())},true);
    if(!claimed)return status({principal,toolkit,attemptId});
    const denied=await beforeDispatch(claimed,reauthorize,{browser:true});
    if(denied||claimed.expiresAt.getTime()<=now())return settleNotRun(claimed,denied??'attempt_expired_before_dispatch',{linkAlreadyIssued:true});
    const unknown=async reason=>{
      const row=await transition(claimed,'unknown',{reason});return row?view(row):{state:'unknown'};
    };
    let activated;
    try{activated=await activate({expectedAccountId:claimed.providerAccountId,toolkit});}
    catch{return unknown('callback_unconfirmed');}
    if(activated?.accountId!==claimed.providerAccountId||activated?.toolkit!==toolkit)return unknown('callback_account_mismatch');
    let actual;
    try{actual=await verify(claimed.providerAccountId);}
    catch{return unknown('callback_proof_unverified');}
    if(!sameProof(principal,toolkit,actual)||!hasMutationConnectionProof(actual)||actual.accountId!==claimed.providerAccountId||
      actual.sessionId!==claimed.sessionId||actual.sessionPolicyFingerprint!==claimed.sessionPolicyFingerprint)return unknown('callback_proof_unverified');
    const final=await transition(claimed,'verified_active');
    return final?view(final):{state:'unknown'};
  }
  // A provider-confirmed terminal link can be retired, but an expired local
  // timer or unknown outcome is never evidence that the provider did nothing.
  async function closeVerified({principal,toolkit,attemptId,resolveTerminal,reauthorize}){
    if(!validConnectionPrincipal(principal)||!TOOLKIT.test(toolkit??'')||!UUID.test(attemptId??'')||
      typeof resolveTerminal!=='function'||!await currentPrincipal(reauthorize,principal))return {state:'not_found'};
    const doc=await read(scopeKey(principal,toolkit));
    if(!matches(doc,principal,attemptId)||!['link_issued','callback_ready','callback_not_run'].includes(doc.state)||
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
  return Object.freeze({start,status,confirmHandoff,completeCallback,closeVerified});
}
