import { createHmac,randomBytes,randomUUID,timingSafeEqual } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { verifyActionAssertion } from '../services/composioActionReviewProof.js';
import { isIndependentReviewAuthority,verifyReviewRegistration } from '../services/composioReviewEnrollment.js';

const deny=()=>Object.assign(new Error('ACTION_REVIEW_SESSION_REQUIRED'),{code:'ACTION_REVIEW_SESSION_REQUIRED'});
const unavailable=()=>Object.assign(new Error('ACTION_SECURITY_UNAVAILABLE'),{code:'ACTION_SECURITY_UNAVAILABLE'});
const primary={readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000};
const majority={writeConcern:{w:'majority'},timeoutMS:5000};
const FLOW_MS=5*60*1000,SESSION_MS=5*60*1000;
const token=()=>randomBytes(32).toString('base64url');
const isToken=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{43}$/.test(v)&&Buffer.from(v,'base64url').toString('base64url')===v;
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const syntheticEmail=/^[A-Za-z0-9.!#$%&'*+/=?^_{}|~-]{1,128}@[A-Za-z0-9.-]{1,180}\.invalid$/i;
const isSyntheticEmail=v=>typeof v==='string'&&!/[\x00-\x20\x7f]/.test(v)&&syntheticEmail.test(v);
const cid=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
const credentialId=v=>typeof v==='string'&&v.length<=1366&&/^[A-Za-z0-9_-]+$/.test(v)&&Buffer.from(v,'base64url').toString('base64url')===v;
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const live=(row,now)=>row?.expiresAt instanceof Date&&row.expiresAt.getTime()>now;
const sameIdentity=(row,claim)=>row?.issuer===claim.issuer&&row.subjectDigest===claim.subjectDigest;
const failFlow=async(flows,row,phase)=>flows.updateOne({_id:row._id,phase},{$set:{phase:'FAILED'},$unset:{challenge:'',candidate:'',bootstrap:''}},majority);

// All data belongs to a dedicated nonproduction DB selected by the separately
// audited composition. Never initialize this adapter from ordinary auth config.
export async function createReviewBrowserStore({db,client,stageId,reviewOrigin,rpId,authority,reviewSessionKey,stageCurrent,now=Date.now}){
 let origin;try{origin=new URL(reviewOrigin);}catch{throw unavailable();}
 if(!db||!client||typeof client.startSession!=='function'||origin.protocol!=='https:'||origin.origin!==reviewOrigin||origin.hostname!==rpId||origin.hostname.endsWith('.')||typeof stageId!=='string'||!/^[a-z0-9_]{8,64}$/.test(stageId)||!isIndependentReviewAuthority(authority)||authority.issuer===reviewOrigin||!Buffer.isBuffer(reviewSessionKey)||reviewSessionKey.length!==32||typeof stageCurrent!=='function'||stageCurrent()!==true)throw unavailable();
 const checkStage=()=>{if(stageCurrent()!==true)throw unavailable();};
 const key=Buffer.from(reviewSessionKey);
 const mac=(purpose,value)=>createHmac('sha256',key).update(JSON.stringify([stageId,reviewOrigin,rpId,purpose,value])).digest('hex');
 const csrf=(kind,value)=>mac(kind+'-csrf-v1',value);
 const scope=Object.freeze({reviewStageId:stageId,reviewOrigin,reviewRpId:rpId});
 const flows=db.collection('composio_review_flows'),sessions=db.collection('composio_review_sessions'),credentials=db.collection('composio_review_credentials'),identities=db.collection('composio_review_identities'),proofs=db.collection('composio_review_bootstrap_proofs'),security=db.collection('composio_review_security');
 await flows.createIndex({expiresAt:1},{expireAfterSeconds:0,name:'review_flow_expiry'});
 await sessions.createIndex({expiresAt:1},{expireAfterSeconds:0,name:'review_session_expiry'});
 await proofs.createIndex({expiresAt:1},{expireAfterSeconds:0,name:'review_bootstrap_expiry'});
 await credentials.createIndex({id:1},{unique:true,name:'review_credential_unique'});
 await identities.createIndex({issuer:1,subjectDigest:1},{unique:true,name:'review_independent_subject_unique'});
 const expected=mac('identity-namespace-v1',[authority.issuer,authority.audience,authority.publicKeyFingerprint]);
 let namespace=await security.findOne({_id:'review-stage-namespace-v1'},primary);
 if(!namespace){if(await identities.countDocuments({},primary)||await credentials.countDocuments({},primary)||await sessions.countDocuments({},primary)||await flows.countDocuments({},primary)||await proofs.countDocuments({},primary))throw unavailable();try{await security.insertOne({_id:'review-stage-namespace-v1',fingerprint:expected},majority);}catch(e){if(e?.code!==11000)throw e;}namespace=await security.findOne({_id:'review-stage-namespace-v1'},primary);}
 if(namespace?.fingerprint!==expected)throw unavailable();
 async function tx(fn){checkStage();const s=client.startSession();try{return await s.withTransaction(async()=>{checkStage();const value=await fn(s);checkStage();return value;},{readPreference:'primary',readConcern:{level:'snapshot'},writeConcern:{w:'majority'},maxCommitTimeMS:5000});}finally{await s.endSession();}}
 const guardAccount=async(accountId,s)=>{checkStage();if(!cid(accountId))throw deny();const users=db.collection('users'),user=await users.findOne({_id:new ObjectId(accountId),status:'active'},{session:s});if(!isSyntheticEmail(user?.email))throw deny();const r=await users.updateOne({_id:new ObjectId(accountId),status:'active',email:user.email},{$set:{composio_review_guard:randomUUID()}},{session:s});if(r.matchedCount!==1)throw deny();};
 const activeAccount=async(accountId,opt=primary)=>cid(accountId)&&isSyntheticEmail((await db.collection('users').findOne({_id:new ObjectId(accountId),status:'active'},opt))?.email);
 const credFilter=(id,accountId)=>({id,...(accountId&&{accountId}),status:'active',independentEnrollment:true,algorithm:-7,...scope});
 async function currentCredential(id,accountId,opt=primary){checkStage();if(!credentialId(id))throw deny();const c=await credentials.findOne(credFilter(id,accountId),opt);if(!c)throw deny();const identity=await identities.findOne({_id:c.accountId,...scope},opt);if(!identity||identity.epoch!==c.enrollmentEpoch||identity.userHandle!==c.userHandle||!await activeAccount(c.accountId,opt))throw deny();return c;}
 const flowKey=v=>mac('flow-token-v1',v),sessionKey=v=>mac('session-token-v1',v);
 const flowProof=(raw,provided)=>isToken(raw)&&equal(csrf('flow',raw),provided);
 async function flow(raw,provided,phase){checkStage();if(!flowProof(raw,provided))throw deny();const row=await flows.findOne({_id:flowKey(raw),...scope,phase},primary);if(!live(row,now()))throw deny();return row;}
 const persistFlow=async(row,phase,update,opt=majority)=>{checkStage();const result=await flows.updateOne({_id:row._id,...scope,phase,expiresAt:{$gt:new Date(now())}},update,opt);if(result.modifiedCount!==1)throw deny();};
 const flowResponse=(raw,challenge,purpose)=>({raw,csrf:csrf('flow',raw),challenge,purpose,expiresIn:FLOW_MS/1000});
 async function begin(purpose){checkStage();if(!['login','enroll','recover'].includes(purpose))throw deny();const raw=token(),challenge=token();await flows.insertOne({_id:flowKey(raw),...scope,purpose,phase:purpose==='login'?'LOGIN':'AUTHORITY',challenge,expiresAt:new Date(now()+FLOW_MS)},majority);return flowResponse(raw,challenge,purpose);}
 async function bootstrap({raw,csrf:provided,proof}){
  const row=await flow(raw,provided,'AUTHORITY');let claim;
  try{claim=authority.consumeBootstrap({proof,nonce:row.challenge,purpose:row.purpose,origin:reviewOrigin,stageId,now:now()});}catch{await failFlow(flows,row,'AUTHORITY');throw deny();}
  const clean={issuer:claim.issuer,subjectDigest:mac('authority-subject-v1',[claim.issuer,claim.subject]),accountId:claim.accountId,proofDigest:mac('authority-proof-v1',[claim.issuer,claim.proofId]),expiresAt:new Date(claim.expiresAt)};
  const challenge=token();let userHandle;
  await tx(async s=>{
   await guardAccount(clean.accountId,s);
   const current=await identities.findOne({_id:clean.accountId},{session:s});
   if(row.purpose==='enroll'&&current||row.purpose==='recover'&&(!current||!sameIdentity(current,clean)||current.reviewStageId!==stageId||current.reviewOrigin!==reviewOrigin||current.reviewRpId!==rpId))throw deny();
   const occupied=await identities.findOne({issuer:clean.issuer,subjectDigest:clean.subjectDigest},{session:s});if(occupied&&occupied._id!==clean.accountId)throw deny();
   userHandle=current?.userHandle??token();
   await proofs.insertOne({_id:clean.proofDigest,expiresAt:new Date(claim.expiresAt+24*60*60*1000)},{session:s});
   await persistFlow(row,'AUTHORITY',{$set:{phase:'REGISTER',challenge,bootstrap:clean,userHandle,enrollmentEpoch:current?.epoch??null,expiresAt:new Date(Math.min(row.expiresAt.getTime(),claim.expiresAt))}},{session:s});
  });
  return {challenge,rp:{id:rpId,name:'AiMagic independent review'},user:{id:userHandle,name:'Review '+userHandle.slice(0,12),displayName:'Independent review account'},pubKeyCredParams:[{type:'public-key',alg:-7}],timeout:60000,attestation:'none',authenticatorSelection:{residentKey:'required',requireResidentKey:true,userVerification:'required'}};
 }
 async function register({raw,csrf:provided,credential}){
  const row=await flow(raw,provided,'REGISTER');let candidate;
  try{candidate=verifyReviewRegistration({credential,challenge:row.challenge,origin:reviewOrigin,rpId,userHandle:row.userHandle,accountId:row.bootstrap?.accountId});}catch{await failFlow(flows,row,'REGISTER');throw deny();}
  const challenge=token();await persistFlow(row,'REGISTER',{$set:{phase:'POSSESSION',candidate,challenge}});return {challenge,rpId,userVerification:'required',timeout:60000,allowCredentials:[{type:'public-key',id:candidate.id}]};
 }
 function assertProof(assertion,credential,challenge){if(assertion?.response?.userHandle==null)throw deny();return verifyActionAssertion({assertion,credential,challenge,origin:reviewOrigin,rpId,accountId:credential.accountId});}
 async function createSession(s,c){checkStage();const raw=token(),ref=sessionKey(raw),expiresAt=new Date(now()+SESSION_MS);await sessions.insertOne({_id:ref,...scope,accountId:c.accountId,credentialId:c.id,enrollmentEpoch:c.enrollmentEpoch,state:'active',expiresAt},{session:s});return {raw,csrf:csrf('session',raw),expiresIn:SESSION_MS/1000};}
 async function confirmEnrollment({raw,csrf:provided,assertion}){
  const row=await flow(raw,provided,'POSSESSION'),candidate=row.candidate;let proof;
  try{proof=assertProof(assertion,{...candidate,status:'active',independentEnrollment:true},row.challenge);}catch{await failFlow(flows,row,'POSSESSION');throw deny();}
  return tx(async s=>{
   const b=row.bootstrap;if(!live({expiresAt:b?.expiresAt},now())||candidate.accountId!==b.accountId)throw deny();await guardAccount(b.accountId,s);
   const current=await identities.findOne({_id:b.accountId},{session:s});
   if(row.purpose==='enroll'&&current||row.purpose==='recover'&&(!sameIdentity(current,b)||current.epoch!==row.enrollmentEpoch||current.userHandle!==row.userHandle||current.reviewStageId!==stageId||current.reviewOrigin!==reviewOrigin||current.reviewRpId!==rpId))throw deny();
   const epoch=randomUUID();
   if(current){const updated=await identities.updateOne({_id:b.accountId,epoch:current.epoch,...scope},{$set:{epoch}},{session:s});if(updated.modifiedCount!==1)throw deny();await credentials.updateMany({accountId:b.accountId,status:'active',...scope},{$set:{status:'revoked',revokedAt:new Date(now())}},{session:s});await sessions.updateMany({accountId:b.accountId,state:'active',...scope},{$set:{state:'revoked'}},{session:s});}
   else await identities.insertOne({_id:b.accountId,...scope,issuer:b.issuer,subjectDigest:b.subjectDigest,userHandle:row.userHandle,epoch},{session:s});
   const active={...candidate,...scope,enrollmentEpoch:epoch,status:'active',independentEnrollment:true,signCount:proof.signCount,enrolledAt:new Date(now())};
   await credentials.insertOne(active,{session:s});
   await persistFlow(row,'POSSESSION',{$set:{phase:'CONSUMED'},$unset:{candidate:'',challenge:'',bootstrap:'',userHandle:''}},{session:s});
   return createSession(s,active);
  });
 }
 async function login({raw,csrf:provided,assertion}){
  const row=await flow(raw,provided,'LOGIN');let c,proof;
  try{c=await currentCredential(assertion?.id);proof=assertProof(assertion,c,row.challenge);}catch{await failFlow(flows,row,'LOGIN');throw deny();}
  return tx(async s=>{await guardAccount(c.accountId,s);const current=await currentCredential(c.id,c.accountId,{session:s});if(current.enrollmentEpoch!==c.enrollmentEpoch||current.publicKeyPem!==c.publicKeyPem||current.userHandle!==c.userHandle||current.signCount!==proof.previousSignCount)throw deny();
   const updated=await credentials.updateOne({...credFilter(c.id,c.accountId),enrollmentEpoch:c.enrollmentEpoch,signCount:proof.previousSignCount},{$set:{signCount:proof.signCount,loginGuard:randomUUID()}},{session:s});if(updated.matchedCount!==1)throw deny();
   await persistFlow(row,'LOGIN',{$set:{phase:'CONSUMED'},$unset:{challenge:''}},{session:s});return createSession(s,c);
  });
 }
 async function sessionRow(ref,accountId,dbSession){
  checkStage();if(!hex(ref)||accountId!==undefined&&!cid(accountId))throw deny();const opt=dbSession?{session:dbSession}:primary;
  const row=await sessions.findOne({_id:ref,...scope,state:'active',...(accountId&&{accountId})},opt);if(!live(row,now()))throw deny();
  const c=await currentCredential(row.credentialId,row.accountId,opt);if(c.enrollmentEpoch!==row.enrollmentEpoch)throw deny();
  if(dbSession){const r=await sessions.updateOne({_id:ref,state:'active',expiresAt:{$gt:new Date(now())},enrollmentEpoch:row.enrollmentEpoch,...scope},{$set:{reviewGuard:randomUUID()}},{session:dbSession});const g=await credentials.updateOne({...credFilter(c.id,c.accountId),enrollmentEpoch:c.enrollmentEpoch},{$set:{reviewGuard:randomUUID()}},{session:dbSession});if(r.matchedCount!==1||g.matchedCount!==1)throw deny();}
  checkStage();return row;
 }
 async function authorize(raw){if(!isToken(raw))throw deny();const id=sessionKey(raw),row=await sessionRow(id);return Object.freeze({accountId:row.accountId,browserSession:Object.freeze({id,raw}),csrf:csrf('session',raw)});}
 async function validateReviewSession({session,accountId,csrf:provided,origin:requestOrigin,dbSession}){try{if(requestOrigin!==reviewOrigin||!isToken(session?.raw)||session.id!==sessionKey(session.raw)||!equal(csrf('session',session.raw),provided))return false;await sessionRow(session.id,accountId,dbSession);return true;}catch{return false;}}
 const reviewSessionReference=session=>isToken(session?.raw)&&session.id===sessionKey(session.raw)?session.id:null;
 async function validateApprovedReviewSession({sessionRef,accountId,origin:requestOrigin,dbSession}){try{if(requestOrigin!==reviewOrigin)return false;const row=await sessionRow(sessionRef,accountId,dbSession);return Object.freeze({valid:true,expiresAt:row.expiresAt.getTime()});}catch{return null;}}
 async function logout({raw,csrf:provided}){const auth=await authorize(raw);if(!equal(auth.csrf,provided))throw deny();checkStage();const changed=await sessions.updateOne({_id:auth.browserSession.id,state:'active',...scope},{$set:{state:'revoked'}},majority);if(changed.modifiedCount!==1)throw deny();return true;}
 async function beginRevocation({raw,csrf:provided}){const auth=await authorize(raw);if(!equal(auth.csrf,provided))throw deny();const session=await sessionRow(auth.browserSession.id,auth.accountId);const flowRaw=token(),challenge=token();checkStage();await flows.insertOne({_id:flowKey(flowRaw),...scope,purpose:'revoke',phase:'REVOKE',challenge,sessionRef:session._id,accountId:session.accountId,credentialId:session.credentialId,expiresAt:new Date(Math.min(session.expiresAt.getTime(),now()+FLOW_MS))},majority);return {...flowResponse(flowRaw,challenge,'revoke'),rpId,userVerification:'required',allowCredentials:[{type:'public-key',id:session.credentialId}]};}
 async function revoke({raw,csrf:provided,sessionRaw,assertion}){const row=await flow(raw,provided,'REVOKE');const auth=await authorize(sessionRaw);if(auth.browserSession.id!==row.sessionRef||auth.accountId!==row.accountId)throw deny();let c,proof;try{c=await currentCredential(row.credentialId,row.accountId);proof=assertProof(assertion,c,row.challenge);}catch{await failFlow(flows,row,'REVOKE');throw deny();}
  await tx(async s=>{await guardAccount(c.accountId,s);await sessionRow(row.sessionRef,c.accountId,s);const changed=await credentials.updateOne({...credFilter(c.id,c.accountId),signCount:proof.previousSignCount,enrollmentEpoch:c.enrollmentEpoch},{$set:{status:'revoked',revokedAt:new Date(now()),signCount:proof.signCount}},{session:s});if(changed.modifiedCount!==1)throw deny();await sessions.updateMany({accountId:c.accountId,credentialId:c.id,state:'active',...scope},{$set:{state:'revoked'}},{session:s});await persistFlow(row,'REVOKE',{$set:{phase:'CONSUMED'},$unset:{challenge:''}},{session:s});});return true;
 }
 return Object.freeze({scope,begin,bootstrap,register,confirmEnrollment,login,authorize,validateReviewSession,reviewSessionReference,validateApprovedReviewSession,logout,beginRevocation,revoke});
}
