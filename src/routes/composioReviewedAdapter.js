import { getDb } from '../db/client.js';
import { validateInstallationAccessToken } from '../auth/v2Session.js';
import { isMaintenanceMode } from '../redis/systemConfig.js';
import { actionMac, canonicalMutation } from '../services/composioActionPolicy.js';
import { composio, useExplicitLegacyExecution } from './composio.js';
import { assertPrivateSession, hasMutationConnectionProof, resolveVerifiedConnection } from './composioConnectionProof.js';

const fail=code=>Object.assign(new Error(code),{code});
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,200}$/.test(v);
const ownerFor=p=>'aimagic_'+p.accountId;
const scopedClaim=(context,claim,macKey)=>{
  if(!context?.policy||!claim||claim.tool!==context.policy.tool||claim.version!==context.policy.version||
      actionMac(macKey,'exact-args-v1',claim.args)!==context.policy.argsDigest)throw fail('ACTION_BINDING_MISMATCH');
};
function confirmedProviderResult(tool,outcome) {
  // Transport success alone is not a provider mutation receipt. Accept only
  // affirmative, internally consistent response with Gmail resource IDs.
  if(outcome?.successful!==true||outcome.error!=null||
    outcome.resultType!==undefined&&outcome.resultType!=='completed')return false;
  const data=outcome.data;
  if(!data||typeof data!=='object'||Array.isArray(data)||!id(data.id))return false;
  if(tool==='GMAIL_CREATE_EMAIL_DRAFT')return id(data.message?.id);
  return tool==='GMAIL_SEND_EMAIL';
}

// Capability must be supplied by audited server composition. No environment
// toggle, native token or test identity can enable this in buildServer().
export function createReviewedComposioAdapter({capability,client,dbLookup=getDb,
  validateIdentity=token=>validateInstallationAccessToken(token,{requireVerifiedIdentity:true}),
  maintenance=isMaintenanceMode}={}) {
  if(!capability?.ledger||!Buffer.isBuffer(capability.macKey)||capability.macKey.length!==32||
    typeof capability.authorizeBrowserReview!=='function'||typeof capability.verifiedMailboxIdentity!=='function')return {};
  const sdk=()=>client??composio();
  async function authorizeNative(request) {
    const header=request.headers.authorization;
    if(typeof header!=='string'||!/^Bearer [^\s]+$/.test(header)||Object.hasOwn(request.query??{},'token'))return null;
    if(request.user?.impersonated||request.user?.supportSession||request.user?.sessionClient==='admin-mobile')return null;
    const live=await validateIdentity(header.slice(7));
    if(live?.valid!==true||typeof live.verifiedAccountId!=='string'||live.accountId!==live.verifiedAccountId||
      !/^[a-f0-9]{24}$/.test(live.accountId)||typeof live.installationId!=='string'||!live.installationId||live.product!=='flow')return null;
    if(request.user&&(request.user.accountId!==live.accountId||request.user.installationId!==live.installationId||request.user.product!==live.product))return null;
    if(!['admin','owner'].includes(live.role)&&await maintenance()!==false)return null;
    return Object.freeze({accountId:live.accountId,installationId:live.installationId,sessionEpoch:live.installationId,product:'flow'});
  }
  async function resolveActionContext({principal,tool,args}) {
    const service=sdk();
    if(!service||typeof service.use!=='function'||typeof service.tools?.getRawComposioToolBySlug!=='function'||typeof service.tools?.execute!=='function')throw fail('ACTION_SECURITY_UNAVAILABLE');
    const owner=ownerFor(principal),db=await dbLookup();
    const saved=await db.collection('composio_sessions').findOne({_id:owner},{readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000});
    if(!saved||saved.setupClaim||typeof saved.sessionId!=='string'||!saved.sessionId)throw fail('ACTION_POLICY_UNSUPPORTED');
    const signal=AbortSignal.timeout(15_000);
    const session=await service.use(saved.sessionId,undefined,{signal,maxRetries:0});
    assertPrivateSession(session,owner,saved.sessionId);
    if(!useExplicitLegacyExecution(session))throw fail('ACTION_POLICY_UNSUPPORTED');
    if(tool!=='GMAIL_SEND_EMAIL'&&tool!=='GMAIL_CREATE_EMAIL_DRAFT')throw fail('ACTION_POLICY_UNSUPPORTED');
    const proof=await resolveVerifiedConnection({sdk:service,session,owner,toolkit:'gmail',signal});
    if(!hasMutationConnectionProof(proof)||proof.owner!==owner||proof.sessionId!==saved.sessionId||capability.allowsConnectedProof&&await capability.allowsConnectedProof(proof)!==true)throw fail('ACTION_POLICY_UNSUPPORTED');
    // Must be an independently verified account-bound profile read, supplied by
    // the trusted server deployment. Never infer this from native login email,
    // model text, display name, OAuth redirect, or opaque connection ID.
    const label=await capability.verifiedMailboxIdentity({sdk:service,session,proof,signal});
    if(label?.verified!==true||label.owner!==owner||label.accountId!==proof.accountId||
        label.connectionRevision!==proof.connectionRevision||typeof label.email!=='string')throw fail('ACTION_POLICY_UNSUPPORTED');
    // Independently re-read the exact session and target after the mailbox
    // identity read. A reconnect or policy/version drift invalidates the proof.
    const freshSession=await service.use(saved.sessionId,undefined,{signal,maxRetries:0});
    assertPrivateSession(freshSession,owner,saved.sessionId);
    if(!useExplicitLegacyExecution(freshSession))throw fail('ACTION_POLICY_UNSUPPORTED');
    const fresh=await resolveVerifiedConnection({sdk:service,session:freshSession,owner,toolkit:'gmail',signal});
    if(!hasMutationConnectionProof(fresh)||capability.allowsConnectedProof&&await capability.allowsConnectedProof(fresh)!==true||['owner','sessionId','toolkit','accountId','connectionRevision','sessionPolicyFingerprint'].some(key=>fresh[key]!==proof[key]))throw fail('ACTION_BINDING_MISMATCH');
    const metadata=await service.tools.getRawComposioToolBySlug(tool,undefined,{signal,maxRetries:0});
    signal.throwIfAborted();
    const policy=canonicalMutation({tool,metadata,args,pinnedVersion:metadata.version,macKey:capability.macKey});
    if(capability.validateStagePolicy&&capability.validateStagePolicy(policy)!==true)throw fail('ACTION_POLICY_UNSUPPORTED');
    return Object.freeze({provider:Object.freeze({...fresh,accountLabel:label.email,...(capability.validateStagePolicy&&{profileTool:label.profileTool,profileVersion:label.profileVersion,profileSchemaDigest:label.profileSchemaDigest})}),policy});
  }
  async function dispatchOnce({principal,context,claim}) {
    scopedClaim(context,claim,capability.macKey);
    const {provider}=context;
    if(provider.owner!==ownerFor(principal)||!hasMutationConnectionProof(provider))throw fail('ACTION_BINDING_MISMATCH');
    const service=sdk(); if(!service||typeof service.tools?.execute!=='function')throw fail('ACTION_SECURITY_UNAVAILABLE');
    // Exactly one direct invocation, exact reviewed version and private account.
    // No automatic authentication retry, no session fallback, no tracing.
    const outcome=await service.tools.execute(claim.tool,{userId:provider.owner,connectedAccountId:provider.accountId,
      version:claim.version,arguments:claim.args,allowTracing:false},{signal:AbortSignal.timeout(30_000),maxRetries:0});
    return {verifiedCompleted:confirmedProviderResult(claim.tool,outcome)};
  }
  return {ledger:capability.ledger,reviewOrigin:capability.reviewOrigin,rpId:capability.rpId,
    authorizeBrowserReview:capability.authorizeBrowserReview,authorizeNative,resolveActionContext,dispatchOnce};
}
