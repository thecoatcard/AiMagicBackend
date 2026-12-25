import {validateInstallationAccessToken} from '../auth/v2Session.js';
import {createReviewedComposioAdapter} from '../routes/composioReviewedAdapter.js';
import {exactStageRequest,openLocalStageDatabase,proveStageProvider,reauthorizeStageInstallation,stageCurrent,stageMaintenance,guardStageSdk} from './localStagingTrust.js';

const unavailable=reply=>reply.code(503).header('Cache-Control','no-store').send({code:'COMPOSIO_STAGING_UNAVAILABLE',error:'Local staging security capability unavailable.'});
const denied=reply=>reply.code(403).header('Cache-Control','no-store').send({code:'COMPOSIO_STAGING_PRINCIPAL_REQUIRED',error:'Verified local staging installation required.'});
const fail=()=>Object.assign(Error('Local staging security capability unavailable'),{code:'COMPOSIO_STAGING_UNAVAILABLE'});

export async function composeLocalStaging(binding){
 if(!stageCurrent(binding))return null;
 const {stage}=binding,sdk=guardStageSdk(binding);
 const {db,client}=await openLocalStageDatabase(binding);
 // The explicit process-provided provider adapter must prove its independently
 // pinned stage project before any connection/review ledger becomes reachable.
 if(typeof sdk.use!=='function'||typeof sdk.tools?.execute!=='function'||typeof sdk.tools?.getRawComposioToolBySlug!=='function')throw fail();
 await proveStageProvider(binding,{purpose:'project-binding',sdkContract:'composio-0.33'},sdk);
 const [{createIndependentReviewAuthority},{createStagingReviewedCapability},{createStagingConnectionCapability},{composioConnectionCallbackRoutes}]=await Promise.all([
  import('./composioReviewEnrollment.js'),import('./composioStagingReview.js'),import('../routes/composioStagingConnectionAdapter.js'),import('../routes/composioConnectionCallbackRoutes.js')
 ]);
 const authority=createIndependentReviewAuthority({issuer:stage.authorityIssuer,audience:stage.authorityAudience,publicKeyPem:binding.authorityPublicKeyPem});
 const maintenance=()=>stageMaintenance(binding,db);
 const stageGuard=async()=>stageCurrent(binding)&&await maintenance()===false;
 if(!await stageGuard())throw fail();
 const reauthorizeInstallation=async p=>await stageGuard()?reauthorizeStageInstallation(binding,db,p):null;
 const validateIdentity=async token=>{
  if(!await stageGuard())return {valid:false};
  const identity=await validateInstallationAccessToken(token,{requireVerifiedIdentity:true});
  if(identity?.valid!==true||identity.verifiedAccountId!==identity.accountId||identity.product!=='flow')return {valid:false};
  const p={owner:'aimagic_'+identity.accountId,accountId:identity.accountId,installationId:identity.installationId,sessionEpoch:identity.installationId,product:'flow'};
  return await reauthorizeInstallation(p)?identity:{valid:false};
 };
 let review;
 const authorizeBrowserCallback=async(request,{principal}={})=>{
  if(!review||!exactStageRequest(binding,request)||!principal)return null;
  const b=await review.authorizeBrowserReview(request);
  if(!b||b.accountId!==principal.accountId||!b.browserSession||typeof b.csrf!=='string')return null;
  const p=await reauthorizeInstallation(principal);
  return p?{principal:p,verifiedBrowserAccountId:b.accountId,csrfToken:b.csrf}:null;
 };
 const connection=await createStagingConnectionCapability({db,client:sdk,stage,attemptSecret:binding.attemptSecret,authorizeBrowserCallback,reauthorizeInstallation});
 const broker=connection?.connectionAttemptCapability?.broker;
 if(!broker||typeof broker.allowsConnectedProof!=='function'||!connection.callbackRoutesOptions||typeof composioConnectionCallbackRoutes!=='function'||typeof connection.ensureReady!=='function'||await connection.ensureReady()!==true)throw fail();
 const allowsConnectedProof=async proof=>await stageGuard()&&await broker.allowsConnectedProof(proof)===true;
 const verifiedMailboxIdentity=async({proof})=>{
  if(!await allowsConnectedProof(proof))return null;
  const scope={purpose:'mailbox',owner:proof.owner,sessionId:proof.sessionId,toolkit:proof.toolkit,accountId:proof.accountId,connectionRevision:proof.connectionRevision,sessionPolicyFingerprint:proof.sessionPolicyFingerprint};
  if(scope.toolkit!=='gmail'||Object.values(scope).some(value=>typeof value!=='string'||!value))return null;
  const claim=await proveStageProvider(binding,scope,sdk);
  if(!await allowsConnectedProof(proof))return null;
  return {verified:true,owner:scope.owner,sessionId:scope.sessionId,toolkit:scope.toolkit,accountId:scope.accountId,connectionRevision:scope.connectionRevision,sessionPolicyFingerprint:scope.sessionPolicyFingerprint,email:claim.email,profileTool:claim.profileTool,profileVersion:claim.profileVersion,profileSchemaDigest:claim.profileSchemaDigest};
 };
 review=await createStagingReviewedCapability({db,client,stageId:stage.id,reviewOrigin:stage.reviewOrigin,rpId:stage.rpId,authority,
  macKey:binding.macKey,keyring:binding.keyring,keyId:binding.keyId,reviewSessionKey:binding.reviewSessionKey,verifiedMailboxIdentity,allowsConnectedProof,stageCurrent:()=>stageCurrent(binding),mailboxProfileTool:stage.mailboxProfileTool,mailboxProfileVersion:stage.mailboxProfileVersion,mailboxProfileSchemaDigest:stage.mailboxProfileSchemaDigest});
 if(!review?.actionCapability||typeof review.authorizeBrowserReview!=='function'||typeof review.reviewAuthRoutes!=='function'||!review.reviewAuthOptions)throw fail();
 const adapter=createReviewedComposioAdapter({capability:review.actionCapability,client:sdk,dbLookup:()=>db,validateIdentity,maintenance});
 if(!adapter.ledger||typeof adapter.authorizeNative!=='function'||typeof adapter.dispatchOnce!=='function'||!stageCurrent(binding))throw fail();
 const authenticateNative=async(request,reply)=>{
  if(!exactStageRequest(binding,request)||Object.hasOwn(request.query??{},'token')||request.headers.cookie||typeof request.headers.authorization!=='string'||!/^Bearer [^\s]+$/.test(request.headers.authorization))return denied(reply);
  let identity;try{identity=await validateIdentity(request.headers.authorization.slice(7));if(identity.valid!==true||await maintenance()!==false)return denied(reply);}catch{return unavailable(reply);}
  if(!exactStageRequest(binding,request))return denied(reply);
  request.user={email:identity.email,role:identity.role,plan:identity.plan,accountId:identity.accountId,verifiedAccountId:identity.verifiedAccountId,installationId:identity.installationId,product:'flow',sessionVersion:'v2'};
 };
 return Object.freeze({binding,adapter,authenticateNative,stageGuard,reviewAuthRoutes:review.reviewAuthRoutes,reviewAuthOptions:review.reviewAuthOptions,composioConnectionCallbackRoutes,
  callbackRoutesOptions:connection.callbackRoutesOptions,connectionOptions:{client:sdk,connectionAttemptCapability:connection.connectionAttemptCapability,validateConnectionIdentity:validateIdentity,reliabilityShadow:null,connectShadow:null}});
}

export function localStageBoundary(binding,composition){
 return async(request,reply)=>{
  // Do not expose browser endpoints cross origin by the normal application CORS
  // policy; credentialed exact same-origin browser requests need no CORS.
  reply.header('Cache-Control','no-store');
  if(!composition||!exactStageRequest(binding,request))return unavailable(reply);
  try{if(!await composition.stageGuard()||!exactStageRequest(binding,request))return unavailable(reply);}catch{return unavailable(reply);}
 };
}
export async function stagingCapabilityRoutes(server,{composition}={}){
 server.get('/v1/composio/staging-capabilities',async(request,reply)=>{
  if(!composition||!exactStageRequest(composition.binding,request))return unavailable(reply);
  if(Object.keys(request.query??{}).length||request.headers.cookie)return denied(reply);
  let principal;
  try{principal=await composition.adapter.authorizeNative(request);}catch{return unavailable(reply);}
  if(!principal||!exactStageRequest(composition.binding,request))return denied(reply);
  const {stage}=composition.binding;
  return reply.header('Cache-Control','no-store').send({version:1,stageId:stage.id,issuer:stage.issuer,accountId:principal.accountId,installationId:principal.installationId,
   product:'flow',reviewOrigin:stage.reviewOrigin,rpId:stage.rpId,connectionAttempts:true,reviewedActions:true});
 });
}
