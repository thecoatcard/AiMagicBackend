import { createReviewBrowserStore } from '../db/composioReviewBrowser.js';
import { createComposioActionLedger } from '../db/composioActions.js';
import { browserReviewAuthorizer,reviewAuthRoutes } from '../routes/composioReviewAuth.js';
import { hasMutationConnectionProof } from '../routes/composioConnectionProof.js';
import { isIndependentReviewAuthority } from './composioReviewEnrollment.js';

const unavailable=()=>Object.assign(new Error('ACTION_SECURITY_UNAVAILABLE'),{code:'ACTION_SECURITY_UNAVAILABLE'});
const key=v=>Buffer.isBuffer(v)&&v.length===32;
const exactEmail=/^[A-Za-z0-9.!#$%&'*+/=?^_{}|~-]{1,128}@[A-Za-z0-9.-]{1,180}\.invalid$/i;
const syntheticEmail=v=>typeof v==='string'&&!/[\x00-\x20\x7f]/.test(v)&&exactEmail.test(v);
const identityKeys=['owner','sessionId','toolkit','accountId','connectionRevision','sessionPolicyFingerprint'];
const validSlug=v=>typeof v==='string'&&/^[A-Z][A-Z0-9_]{1,127}$/.test(v);
const validVersion=v=>typeof v==='string'&&/^[A-Za-z0-9._:-]{1,80}$/.test(v)&&v.toLowerCase()!=='latest';
const validDigest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
export function validateSyntheticReviewedPolicy(policy){
 const args=policy?.args;if(!args||policy.toolkit!=='gmail'||!['GMAIL_SEND_EMAIL','GMAIL_CREATE_EMAIL_DRAFT'].includes(policy.tool))return false;
 const values=[];for(const field of ['recipient_email','extra_recipients','cc','bcc']){const value=args[field];if(value==null)continue;if(typeof value==='string')values.push(...value.split(',').map(x=>x.trim()));else if(Array.isArray(value)&&value.every(x=>typeof x==='string'))values.push(...value);else return false;}
 return values.length>0&&values.length<=150&&values.every(syntheticEmail);
}

// Nonproduction local Stage 1 only. The host must verify its signed stage
// descriptor, loopback disposable DB and local synthetic provider adapter
// before constructing this capability. No ambient environment/server fallback.
export async function createStagingReviewedCapability({db,client,stageId,reviewOrigin,rpId,authority,macKey,keyring,keyId,reviewSessionKey,verifiedMailboxIdentity,allowsConnectedProof,mailboxProfileTool,mailboxProfileVersion,mailboxProfileSchemaDigest,stageCurrent,now=Date.now}={}){
 if(!db||!client||!key(macKey)||!key(reviewSessionKey)||macKey.equals(reviewSessionKey)||!key(keyring?.[keyId])||Object.values(keyring).some(k=>!key(k)||k.equals(macKey)||k.equals(reviewSessionKey))||!isIndependentReviewAuthority(authority)||typeof verifiedMailboxIdentity!=='function'||typeof allowsConnectedProof!=='function'||!validSlug(mailboxProfileTool)||!validVersion(mailboxProfileVersion)||!validDigest(mailboxProfileSchemaDigest)||typeof stageCurrent!=='function'||stageCurrent()!==true)throw unavailable();
 const connectedProof=async proof=>stageCurrent()===true&&await allowsConnectedProof(proof)===true&&stageCurrent()===true;
 if(typeof stageId!=='string'||!/^[a-z0-9_]{8,64}$/.test(stageId)||db.databaseName!=='aimagic_stage_'+stageId||db.client!==client||client.options?.directConnection!==true||client.options?.srvHost||!Array.isArray(client.options?.hosts)||client.options.hosts.length!==1||client.options.hosts[0].host!=='127.0.0.1')throw unavailable();
 const hello=await client.db('admin').command({hello:1});if(typeof hello.setName!=='string'||hello.isWritablePrimary!==true||!Array.isArray(hello.hosts)||hello.hosts.length!==1||hello.hosts[0]!==('127.0.0.1:'+client.options.hosts[0].port))throw unavailable();
 const browser=await createReviewBrowserStore({db,client,stageId,reviewOrigin,rpId,authority,reviewSessionKey,stageCurrent,now});
 const ledger=await createComposioActionLedger({db,client,macKey,keyring,keyId,origin:reviewOrigin,rpId,now,reviewCredentialScope:browser.scope,validateReviewSession:browser.validateReviewSession,reviewSessionReference:browser.reviewSessionReference,validateApprovedReviewSession:browser.validateApprovedReviewSession,stageCurrent});
 const authorizeBrowserReview=browserReviewAuthorizer({store:browser,reviewOrigin});
 const verifiedMailbox=async({sdk,session,proof,signal})=>{
  if(signal?.aborted||!hasMutationConnectionProof(proof)||proof.toolkit!=='gmail'||await connectedProof(proof)!==true)throw unavailable();
  const label=await verifiedMailboxIdentity({sdk,session,proof,signal});
  if(signal?.aborted||label?.verified!==true||identityKeys.some(key=>label[key]!==proof[key])||!syntheticEmail(label.email)||label.profileTool!==mailboxProfileTool||label.profileVersion!==mailboxProfileVersion||label.profileSchemaDigest!==mailboxProfileSchemaDigest||await connectedProof(proof)!==true)throw unavailable();
  return Object.freeze({verified:true,...Object.fromEntries(identityKeys.map(key=>[key,label[key]])),email:label.email,profileTool:label.profileTool,profileVersion:label.profileVersion,profileSchemaDigest:label.profileSchemaDigest});
 };
 const actionCapability=Object.freeze({ledger,reviewOrigin,rpId,macKey:Buffer.from(macKey),authorizeBrowserReview,verifiedMailboxIdentity:verifiedMailbox,allowsConnectedProof:connectedProof,validateStagePolicy:policy=>stageCurrent()===true&&validateSyntheticReviewedPolicy(policy)});
 return Object.freeze({actionCapability,reviewAuthRoutes,reviewAuthOptions:Object.freeze({store:browser,reviewOrigin,rpId,stageId}),authorizeBrowserReview});
}
