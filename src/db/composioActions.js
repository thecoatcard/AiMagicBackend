import { hasMutationConnectionProof } from '../routes/composioConnectionProof.js';
import { createCipheriv,createDecipheriv,randomBytes,randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { actionHash,actionMac,canonicalActionJSON,mutationFenceKeys,POLICY_REVISION } from '../services/composioActionPolicy.js';
import { verifyActionAssertion } from '../services/composioActionReviewProof.js';

const COLLECTION='composio_actions';
const CREDENTIALS='composio_review_credentials';
const majority={writeConcern:{w:'majority'},timeoutMS:5000};
const primary={readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000};
const ttl=5*60*1000;
const duplicateCooldown=24*60*60*1000;
const fail=code=>Object.assign(new Error(code),{code});
const str=(v,max=200)=>typeof v==='string'&&v.length>0&&v.length<=max&&!/[\x00-\x1f]/.test(v);
const hex=(v)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const id=(v)=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
const scope=p=>{
  if(!id(p?.accountId)||!str(p.installationId)||p.sessionEpoch!==p.installationId||p.product!=='flow') throw fail('ACTION_PRINCIPAL_REQUIRED');
  return {accountId:p.accountId,installationId:p.installationId,sessionEpoch:p.sessionEpoch,product:p.product};
};
const binding=(principal,provider,policy,macKey)=>{
  const p=scope(principal);
  if(!hasMutationConnectionProof(provider)||provider.owner!=='aimagic_'+p.accountId||!['owner','sessionId','toolkit','accountId','connectionRevision','sessionPolicyFingerprint'].every(k=>str(provider[k],512)) ||
    provider.toolkit!==policy?.toolkit || !str(provider.accountLabel,320) || !/^[A-Za-z0-9.!#$%&'*+/=?^_{}|~-]{1,128}@[A-Za-z0-9.-]{1,190}$/.test(provider.accountLabel) || !str(policy.tool)||!str(policy.version)||policy.policyRevision!==POLICY_REVISION||
    !hex(policy.argsDigest)||!hex(policy.schemaDigest)||!str(policy.risk)) throw fail('ACTION_POLICY_UNSUPPORTED');
  return {principal:p,provider:{...Object.fromEntries(['owner','sessionId','toolkit','accountId','connectionRevision','sessionPolicyFingerprint'].map(k=>[k,provider[k]])),...(provider.profileTool!==undefined&&{profileTool:provider.profileTool,profileVersion:provider.profileVersion,profileSchemaDigest:provider.profileSchemaDigest}),labelDigest:actionMac(macKey,'provider-display-label-v1',provider.accountLabel)},
    policy:Object.fromEntries(['toolkit','tool','risk','version','policyRevision','schemaDigest','argsDigest'].map(k=>[k,policy[k]]))};
};
const credentialFingerprint=c=>actionHash([c.id,c.accountId,c.algorithm,c.publicKeyPem,c.userHandle,c.independentEnrollment]);
const safeStatus=row=>({actionId:row._id,state:row.state,expiresAt:row.expiresAt, ...(row.finalReason&&{reason:row.finalReason})});

export async function ensureComposioActionIndexes(db) {
  const c=db.collection(COLLECTION);
  await c.createIndex({'binding.principal.accountId':1,'binding.principal.installationId':1,'binding.principal.product':1,clientActionId:1},{unique:true,name:'exact_action_delivery'});
  await c.createIndex({activeFenceKeys:1},{unique:true,partialFilterExpression:{activeFenceKeys:{$exists:true}},name:'active_semantic_fence'});
  await c.createIndex({state:1,expiresAt:1},{name:'action_expiry'});
  await c.createIndex({state:1,claimedAt:1},{name:'action_uncertain'});
  // No TTL on uncertain locks. Raw payload is removed on claim/expiry/decline.
  await db.collection(CREDENTIALS).createIndex({id:1},{unique:true,name:'review_credential_unique'});
}

function envelope(keyring,keyId,record,body) {
  const key=keyring?.[keyId];
  if(!Buffer.isBuffer(key)||key.length!==32) throw fail('ACTION_SECURITY_UNAVAILABLE');
  const aad=Buffer.from(canonicalActionJSON([record._id,record.binding,record.expiresAt.toISOString()]));
  const iv=randomBytes(12); const cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(aad);
  const ciphertext=Buffer.concat([cipher.update(canonicalActionJSON(body),'utf8'),cipher.final()]);
  return {kid:keyId,iv:iv.toString('base64url'),ct:ciphertext.toString('base64url'),tag:cipher.getAuthTag().toString('base64url')};
}
function openEnvelope(keyring,row) {
  try {
    const e=row.envelope;
    const key=keyring[e.kid]; if(!Buffer.isBuffer(key)||key.length!==32) throw Error();
    const dec=createDecipheriv('aes-256-gcm',key,Buffer.from(e.iv,'base64url'));
    dec.setAAD(Buffer.from(canonicalActionJSON([row._id,row.binding,row.expiresAt.toISOString()])));
    dec.setAuthTag(Buffer.from(e.tag,'base64url'));
    return JSON.parse(Buffer.concat([dec.update(Buffer.from(e.ct,'base64url')),dec.final()]).toString('utf8'));
  } catch { throw fail('ACTION_SECURITY_UNAVAILABLE'); }
}

// API adapters must pass authenticated, non-impersonated header-only V2
// principals, current verified provider proof and canonical server policy.
// Neither this ledger nor the SDK accepts a client approval boolean.
export async function createComposioActionLedger({db,client,macKey,keyring,keyId,origin,rpId,validateReviewSession,reviewCredentialScope,reviewSessionReference,validateApprovedReviewSession,stageCurrent,now=Date.now}) {
  if(!db||!client||!Buffer.isBuffer(macKey)||macKey.length!==32||!Buffer.isBuffer(keyring?.[keyId])||keyring[keyId].length!==32||
      typeof validateReviewSession!=='function'||!str(origin)||!str(rpId)) throw fail('ACTION_SECURITY_UNAVAILABLE');
  const url=new URL(origin); if(url.protocol!=='https:'||url.origin!==origin||!(url.hostname===rpId||url.hostname.endsWith('.'+rpId))) throw fail('ACTION_SECURITY_UNAVAILABLE');
  const stage=reviewCredentialScope!==undefined||reviewSessionReference!==undefined||validateApprovedReviewSession!==undefined||stageCurrent!==undefined;
  if(stage&&(!reviewCredentialScope||!str(reviewCredentialScope.reviewStageId,80)||reviewCredentialScope.reviewOrigin!==origin||reviewCredentialScope.reviewRpId!==rpId||Object.keys(reviewCredentialScope).length!==3||typeof reviewSessionReference!=='function'||typeof validateApprovedReviewSession!=='function'||typeof stageCurrent!=='function'||stageCurrent()!==true))throw fail('ACTION_SECURITY_UNAVAILABLE');
  const credentialScope=stage?Object.freeze({...reviewCredentialScope}):{};
  const stageAlive=()=>{try{return !stage||stageCurrent()===true;}catch{return false;}};
  await ensureComposioActionIndexes(db);
  const actions=db.collection(COLLECTION), credentials=db.collection(CREDENTIALS);
  const security=db.collection('composio_action_security');
  const namespaceId='fence-mac-v1';
  const keyFingerprint=actionMac(macKey,'ledger-namespace-check-v1',['persistent-dedupe-semantic-v2']);
  const checkNamespace=async({initialize=false}={})=>{
    let row=await security.findOne({_id:namespaceId},primary);
    if(!row&&initialize){
      // An older ledger with records but no namespace cannot be silently adopted.
      if(await actions.countDocuments({},primary)>0)throw fail('ACTION_KEY_MIGRATION_REQUIRED');
      try{await security.insertOne({_id:namespaceId,keyFingerprint},majority);}
      catch(e){if(e?.code!==11000)throw e;}
      row=await security.findOne({_id:namespaceId},primary);
    }
    if(!row||row.keyFingerprint!==keyFingerprint)throw fail('ACTION_KEY_MIGRATION_REQUIRED');
  };
  await checkNamespace({initialize:true});
  const lookup=(principal,actionId)=>({_id:actionId,'binding.principal':scope(principal)});
  const get=(principal,actionId)=>actions.findOne(lookup(principal,actionId),primary);
  function verifiedPolicy(principal,provider,policy) {
    if(stage&&(!str(provider?.profileTool,128)||!str(provider?.profileVersion,80)||!hex(provider?.profileSchemaDigest)))throw fail('ACTION_POLICY_UNSUPPORTED');
    const b=binding(principal,provider,policy,macKey);
    if (actionMac(macKey,'exact-args-v1',policy.args)!==b.policy.argsDigest) throw fail('ACTION_BINDING_MISMATCH');
    return b;
  }
  async function tx(fn) {
    const session=client.startSession();
    try { return await session.withTransaction(async()=>{if(!stageAlive())throw fail('ACTION_SECURITY_UNAVAILABLE');const value=await fn(session);if(!stageAlive())throw fail('ACTION_SECURITY_UNAVAILABLE');return value;},{readPreference:'primary',readConcern:{level:'snapshot'},writeConcern:{w:'majority'},maxCommitTimeMS:5000}); }
    finally { await session.endSession(); }
  }
  // Writes in transaction serialize with existing revocation/account mutation
  // updates to these exact rows. Do not rely on Redis/middleware cache.
  async function guard(session,p,token,credentialId,expectedFingerprint) {
    const install=await db.collection('installations').updateOne({installation_id:p.installationId,account_id:p.accountId,product:p.product,state:'active',revoked_at:null},
      {$set:{composio_action_guard:token}},{session});
    const user=await db.collection('users').updateOne({_id:new ObjectId(p.accountId),status:'active'},{$set:{composio_action_guard:token}},{session});
    if(install.matchedCount!==1||user.matchedCount!==1) throw fail('ACTION_PRINCIPAL_REVOKED');
    if(credentialId){
      const filter={id:credentialId,accountId:p.accountId,status:'active',independentEnrollment:true,algorithm:-7,...credentialScope};
      const current=await credentials.findOne(filter,{session});
      if(!current||credentialFingerprint(current)!==expectedFingerprint)throw fail('ACTION_REVIEW_PROOF_INVALID');
      const credential=await credentials.updateOne({...filter,publicKeyPem:current.publicKeyPem,userHandle:current.userHandle},{$set:{actionGuard:token}},{session});
      if(credential.matchedCount!==1) throw fail('ACTION_REVIEW_PROOF_INVALID');
    }
  }
  async function reviewSession(session,accountId,csrf,dbSession) {
    // Must be the separately authenticated browser review session on the
    // configured official origin. No native bearer/linked email OTP adapter.
    if(await validateReviewSession({session,accountId,csrf,origin,...(dbSession&&{dbSession})})!==true)throw fail('ACTION_REVIEW_SESSION_REQUIRED');
  }
  async function prepare({principal,provider,policy,clientActionId}) {
    if(!stageAlive())throw fail('ACTION_SECURITY_UNAVAILABLE');
    await checkNamespace();
    const b=verifiedPolicy(principal,provider,policy);
    if(!str(clientActionId))throw fail('ACTION_INPUT_INVALID');
    const credential=await credentials.findOne({accountId:b.principal.accountId,status:'active',independentEnrollment:true,algorithm:-7,...credentialScope},primary);
    if(!credential)throw fail('ACTION_REVIEW_ENROLLMENT_REQUIRED');
    const existingQuery={'binding.principal.accountId':b.principal.accountId,'binding.principal.installationId':b.principal.installationId,'binding.principal.product':b.principal.product,clientActionId};
    const existing=await actions.findOne(existingQuery,primary);
    const existingResult=row=>{
      if(canonicalActionJSON(row.binding)!==canonicalActionJSON(b))throw fail('ACTION_BINDING_MISMATCH');
      return safeStatus(row);
    };
    if(existing)return existingResult(existing);
    const row={_id:randomUUID(),clientActionId,binding:b,state:'PROPOSED',createdAt:new Date(now()),expiresAt:new Date(now()+ttl),challenge:randomBytes(32).toString('base64url')};
    row.envelope=envelope(keyring,keyId,row,{args:policy.args,displayTarget:provider.accountLabel});
    try {
      await tx(async session=>{
        await guard(session,b.principal,row._id);
        await actions.insertOne(row,{session});
      });
    }catch(e){
      if(e?.code===11000){const done=await actions.findOne(existingQuery,primary);if(done)return existingResult(done);}
      throw e;
    }
    const stored=await get(principal,row._id);
    if(!stored||stored.state!=='PROPOSED')throw fail('ACTION_SECURITY_UNAVAILABLE');
    return safeStatus(stored);
  }
  async function inspectReview({principal,actionId,browserSession,csrf}) {
    const p=scope(principal);
    await reviewSession(browserSession,p.accountId,csrf);
    const row=await get(principal,actionId);
    if(!row||row.state!=='PROPOSED'||row.expiresAt.getTime()<=now())throw fail('ACTION_REVIEW_UNAVAILABLE');
    const reviewed=openEnvelope(keyring,row);
    if(actionMac(macKey,'provider-display-label-v1',reviewed.displayTarget)!==row.binding.provider.labelDigest)throw fail('ACTION_BINDING_MISMATCH');
    return {actionId,challenge:row.challenge,tool:row.binding.policy.tool,version:row.binding.policy.version,target:reviewed.displayTarget,args:reviewed.args};
  }
  async function approve({principal,actionId,browserSession,csrf,assertion}) {
    if(!stageAlive())throw fail('ACTION_SECURITY_UNAVAILABLE');
    const p=scope(principal);
    await reviewSession(browserSession,p.accountId,csrf);
    const row=await get(principal,actionId);
    if(!row||row.state!=='PROPOSED'||row.expiresAt.getTime()<=now())throw fail('ACTION_REVIEW_UNAVAILABLE');
    const credential=await credentials.findOne({id:assertion?.id,accountId:p.accountId,status:'active',independentEnrollment:true,...credentialScope},primary);
    const proof=verifyActionAssertion({assertion,credential,challenge:row.challenge,accountId:p.accountId,origin,rpId});
    const sessionRef=stage?reviewSessionReference(browserSession):null;if(stage&&!hex(sessionRef))throw fail('ACTION_REVIEW_SESSION_REQUIRED');
    await tx(async session=>{
      await guard(session,p,actionId,proof.credentialId,credentialFingerprint(credential));
      if(stage)await reviewSession(browserSession,p.accountId,csrf,session);
      const counter=await credentials.updateOne({id:proof.credentialId,accountId:p.accountId,status:'active',independentEnrollment:true,...credentialScope,signCount:proof.previousSignCount},{$set:{signCount:proof.signCount}},{session});
      if(counter.matchedCount!==1)throw fail('ACTION_REVIEW_PROOF_INVALID');
      const modified=await actions.updateOne({...lookup(principal,actionId),state:'PROPOSED',challenge:row.challenge,expiresAt:{$gt:new Date(now())}},
        {$set:{state:'APPROVED',approvedAt:new Date(now()),credentialId:proof.credentialId,credentialFingerprint:credentialFingerprint(credential),...(stage&&{reviewSessionRef:sessionRef})},$unset:{challenge:''}},{session});
      if(modified.modifiedCount!==1)throw fail('ACTION_REVIEW_UNAVAILABLE');
    });
    return safeStatus(await get(principal,actionId));
  }
  async function claim({principal,provider,policy,actionId}) {
    if(!stageAlive())throw fail('ACTION_SECURITY_UNAVAILABLE');
    await checkNamespace();
    const b=verifiedPolicy(principal,provider,policy);
    const row=await get(principal,actionId);
    if(!row||row.state!=='APPROVED'||row.expiresAt.getTime()<=now()||canonicalActionJSON(row.binding)!==canonicalActionJSON(b))throw fail('ACTION_BINDING_MISMATCH');
    const reviewed=openEnvelope(keyring,row);
    const args=reviewed.args;
    if(actionMac(macKey,'provider-display-label-v1',reviewed.displayTarget)!==row.binding.provider.labelDigest)throw fail('ACTION_BINDING_MISMATCH');
    if(actionMac(macKey,'exact-args-v1',args)!==b.policy.argsDigest||!row.credentialId)throw fail('ACTION_BINDING_MISMATCH');
    const fences=mutationFenceKeys(macKey,principal,provider,{...policy,args});
    const claimNonce=randomUUID();
    try{
      await tx(async session=>{
        await guard(session,b.principal,claimNonce,row.credentialId,row.credentialFingerprint);
        if(stage){const review=hex(row.reviewSessionRef)&&await validateApprovedReviewSession({sessionRef:row.reviewSessionRef,accountId:b.principal.accountId,origin,dbSession:session});if(review?.valid!==true||!Number.isSafeInteger(review.expiresAt)||review.expiresAt<=now())throw fail('ACTION_REVIEW_SESSION_REQUIRED');}
        const changed=await actions.updateOne({...lookup(principal,actionId),state:'APPROVED',expiresAt:{$gt:new Date(now())}},
          {$set:{state:'DISPATCHING',activeFenceKeys:fences,claimedAt:new Date(now()),claimNonce},$unset:{envelope:''}},{session});
        if(changed.modifiedCount!==1)throw fail('ACTION_ALREADY_CLAIMED');
      });
    }catch(e){if(e?.code===11000)throw fail('ACTION_PREVIOUS_OUTCOME_PENDING');throw e;}
    const durable=await get(principal,actionId);
    if(durable?.state!=='DISPATCHING'||durable.claimNonce!==claimNonce||canonicalActionJSON(durable.activeFenceKeys)!==canonicalActionJSON(fences))throw fail('ACTION_SECURITY_UNAVAILABLE');
    // Only this caller receives exact args after an acknowledged durable claim.
    // Its adapter dispatches once, without SDK retries or auth refresh.
    return Object.freeze({actionId,claimNonce,args,tool:policy.tool,version:policy.version,...(stage&&{dispatchExpiresAt:durable.expiresAt.getTime()})});
  }
  async function validateDispatchClaim({principal,actionId,claimNonce}) {
    if(!stage)return true;if(!stageAlive())return false;const p=scope(principal);
    try{const deadline=await tx(async session=>{
      const filter={...lookup(principal,actionId),state:'DISPATCHING',claimNonce};
      const row=await actions.findOne({...filter,expiresAt:{$gt:new Date(now())}},{session});
      if(!row||!hex(row.reviewSessionRef)||!row.credentialId)throw fail('ACTION_REVIEW_SESSION_REQUIRED');
      // Last authority boundary: fresh writes serialize all exact revocation
      // rows and the claimed action before the synchronous SDK invocation.
      const guardNonce=randomUUID();await guard(session,p,guardNonce,row.credentialId,row.credentialFingerprint);
      const review=await validateApprovedReviewSession({sessionRef:row.reviewSessionRef,accountId:p.accountId,origin,dbSession:session});if(review?.valid!==true||!Number.isSafeInteger(review.expiresAt)||review.expiresAt<=now())throw fail('ACTION_REVIEW_SESSION_REQUIRED');
      if(!stageAlive())throw fail('ACTION_SECURITY_UNAVAILABLE');
      const result=await actions.updateOne({...filter,expiresAt:{$gt:new Date(now())}},{$set:{dispatchGuard:guardNonce}},{session});if(result.matchedCount!==1)throw fail('ACTION_ALREADY_CLAIMED');
      return Math.min(row.expiresAt.getTime(),review.expiresAt);
    });return stageAlive()&&Number.isSafeInteger(deadline)&&deadline>now()?Object.freeze({ok:true,claimNonce,expiresAt:deadline}):false;}catch{return false;}
  }
  function validateDispatchDeadline(claim,proof) { return !stage||stageAlive()&&proof?.ok===true&&proof.claimNonce===claim?.claimNonce&&Number.isSafeInteger(proof.expiresAt)&&Number.isSafeInteger(claim?.dispatchExpiresAt)&&proof.expiresAt<=claim.dispatchExpiresAt&&proof.expiresAt>now(); }
  async function settle({principal,actionId,claimNonce,outcome}) {
    // Outcome is broker-generated, never provider status/code or client
    // receipt alone. Unproved outcomes are retained indefinitely as fences.
    const state=outcome==='verified-completed'?'SUCCEEDED':outcome==='broker-preflight-not-dispatched'?'NOT_DISPATCHED':'UNCERTAIN';
    const row=await actions.findOne({...lookup(principal,actionId),state:'DISPATCHING',claimNonce},primary);
    if(!row)throw fail('ACTION_OUTCOME_UNCONFIRMED');
    const result=await actions.updateOne({...lookup(principal,actionId),state:'DISPATCHING',claimNonce},
      {$set:{state,finalReason:state==='SUCCEEDED'?'verified_completed':state==='NOT_DISPATCHED'?'broker_preflight':'outcome_uncertain',settledAt:new Date(now()),...(state==='SUCCEEDED'&&{cooldownUntil:new Date(now()+duplicateCooldown)})},
       ...(state==='NOT_DISPATCHED'&&{$unset:{activeFenceKeys:''}})},majority);
    if(result.modifiedCount!==1)throw fail('ACTION_OUTCOME_UNCONFIRMED');
    const checked=await get(principal,actionId);
    if(checked?.state!==state)throw fail('ACTION_OUTCOME_UNCONFIRMED');
    return safeStatus(checked);
  }
  async function cancel({principal,actionId}) {
    const r=await actions.updateOne({...lookup(principal,actionId),state:{$in:['PROPOSED','APPROVED']}},
      {$set:{state:'CANCELLED'},$unset:{challenge:'',envelope:''}},majority);
    if(r.modifiedCount!==1)throw fail('ACTION_REVIEW_UNAVAILABLE');
    return safeStatus(await get(principal,actionId));
  }
  async function maintenance() {
    const time=new Date(now());
    await actions.updateMany({state:{$in:['PROPOSED','APPROVED']},expiresAt:{$lte:time}},{$set:{state:'EXPIRED'},$unset:{challenge:'',envelope:''}},majority);
    await actions.updateMany({state:'DISPATCHING',claimedAt:{$lte:new Date(now()-ttl)}},{$set:{state:'UNCERTAIN',finalReason:'outcome_uncertain'}},majority);
    // Confirmed completion only; never remove pending/unknown locks by age.
    await actions.updateMany({state:'SUCCEEDED',cooldownUntil:{$lte:time}},{$unset:{activeFenceKeys:''}},majority);
  }
  // Browser authority starts from a separately authenticated account; the
  // original native install is resolved from the server-owned action record.
  async function resolveReviewPrincipal({accountId,actionId}) {
    if(!id(accountId)||!str(actionId))throw fail('ACTION_REVIEW_UNAVAILABLE');
    const row=await actions.findOne({_id:actionId,'binding.principal.accountId':accountId},primary);
    if(!row)throw fail('ACTION_REVIEW_UNAVAILABLE');
    return scope(row.binding.principal);
  }
  // Internal-only execution proposal. No client route may expose plaintext.
  async function executionProposal({principal,actionId}) {
    const row=await get(principal,actionId);
    if(!row||row.state!=='APPROVED'||row.expiresAt.getTime()<=now())throw fail('ACTION_REVIEW_UNAVAILABLE');
    const reviewed=openEnvelope(keyring,row);
    const args=reviewed.args;
    if(actionMac(macKey,'provider-display-label-v1',reviewed.displayTarget)!==row.binding.provider.labelDigest)throw fail('ACTION_BINDING_MISMATCH');
    if(actionMac(macKey,'exact-args-v1',args)!==row.binding.policy.argsDigest)throw fail('ACTION_BINDING_MISMATCH');
    return {tool:row.binding.policy.tool,args};
  }
  async function status({principal,actionId}) { const row=await get(principal,actionId); if(!row)throw fail('ACTION_REVIEW_UNAVAILABLE'); return safeStatus(row); }
  return Object.freeze({prepare,inspectReview,approve,claim,settle,cancel,status,maintenance,resolveReviewPrincipal,executionProposal,validateDispatchClaim,validateDispatchDeadline});
}
