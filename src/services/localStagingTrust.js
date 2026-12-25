import {createHash,createPrivateKey,createPublicKey,randomBytes,verify,X509Certificate} from 'node:crypto';
import {MongoClient,ObjectId} from 'mongodb';
import {config} from '../config.js';
import {getDb} from '../db/client.js';

// Local Stage1 only. No environment setting, ordinary app credential, request
// field or provider API key can establish this process-level trust boundary.
// The host must explicitly supply separately provisioned trust pins and proof.
const fields=['kind','id','issuer','reviewOrigin','callbackOrigin','rpId','databaseName','replicaSet','mongoUriSha256','databaseNonce','nativeJwtKeySha256','authorityIssuer','authorityAudience','authorityKeySha256','providerProjectId','providerKeySha256','mailboxProfileTool','mailboxProfileVersion','mailboxProfileSchemaDigest','issuedAt','expiresAt'];
const hex64=/^[a-f0-9]{64}$/;
const boundedId=/^[a-z0-9][a-z0-9_-]{1,79}$/;
const token=/^[A-Za-z0-9_-]{16,160}$/;
const fail=()=>Object.assign(Error('Local staging security capability unavailable'),{code:'COMPOSIO_STAGING_UNAVAILABLE'});
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const canonical=v=>JSON.stringify(Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])));
const sha=v=>createHash('sha256').update(v).digest('hex');
const keyDigest=key=>sha(key.export({type:'spki',format:'der'}));
function pinnedKey(value,algorithm){
 if(typeof value!=='string'||value.length>8192)throw fail();
 const key=createPublicKey(value);if(key.asymmetricKeyType!==algorithm)throw fail();return key;
}
function httpsOrigin(raw){
 try{const url=new URL(raw);if(url.protocol!=='https:'||url.origin!==raw||url.username||url.password||url.port||!url.hostname.endsWith('.invalid'))return null;return url;}
 catch{return null;}
}
function localMongo(uri,replicaSet){
 try{const parsed=new URL(uri);return parsed.protocol==='mongodb:'&&parsed.hostname==='127.0.0.1'&&!!parsed.port&&!parsed.username&&!parsed.password&&
   (!parsed.pathname||parsed.pathname==='/')&&parsed.searchParams.get('directConnection')==='true'&&parsed.searchParams.get('replicaSet')===replicaSet&&
   [...parsed.searchParams.keys()].every(k=>['directConnection','replicaSet'].includes(k));}
 catch{return false;}
}
const validWindow=(issuedAt,expiresAt,now=Date.now())=>Number.isSafeInteger(issuedAt)&&Number.isSafeInteger(expiresAt)&&issuedAt<=now&&expiresAt>now&&expiresAt-issuedAt<=24*60*60_000;
function verifySigned(key,value,signature){
 if(typeof signature!=='string'||!/^[-_A-Za-z0-9]{86}$/.test(signature))return false;
 const bytes=Buffer.from(signature,'base64url');
 return bytes.toString('base64url')===signature&&verify(null,Buffer.from(canonical(value)),key,bytes);
}
function tlsFor(tls,hostname){
 if(typeof tls?.cert!=='string'||typeof tls?.key!=='string'||tls.cert.length>20000||tls.key.length>20000)throw fail();
 const cert=new X509Certificate(tls.cert);const key=createPrivateKey(tls.key);
 if(!cert.checkHost(hostname,{wildcards:false,subject:'never'})||Date.parse(cert.validFrom)>Date.now()||Date.parse(cert.validTo)<=Date.now()||!cert.checkPrivateKey(key))throw fail();
 return Object.freeze({cert:tls.cert,key:tls.key});
}
export function verifyLocalStageBootstrap(input){
 try{
  if(!input||!['test','development'].includes(process.env.NODE_ENV))return null;
  const d=input.descriptor,stageTrust=pinnedKey(input.stageTrustPublicKeyPem,'ed25519');
  if(!exact(d,fields)||d.kind!=='staging'||! /^[a-z0-9][a-z0-9_]{7,63}$/.test(d.id)||!validWindow(d.issuedAt,d.expiresAt)||!verifySigned(stageTrust,d,input.signature))return null;
  const origin=httpsOrigin(d.issuer);
  if(!origin||d.reviewOrigin!==d.issuer||d.callbackOrigin!==d.issuer||d.rpId!==origin.hostname||d.databaseName!=='aimagic_stage_'+d.id||
    config.mongodbName!==d.databaseName||!boundedId.test(d.replicaSet)||!token.test(d.databaseNonce)||!hex64.test(d.mongoUriSha256)||
    sha(config.mongodbUri)!==d.mongoUriSha256||!localMongo(config.mongodbUri,d.replicaSet)||typeof config.jwtSecret!=='string'||config.jwtSecret.length<40||
    sha(config.jwtSecret)!==d.nativeJwtKeySha256)return null;
  if(!httpsOrigin(d.authorityIssuer)||d.authorityIssuer===d.issuer||!boundedId.test(d.authorityAudience)||!boundedId.test(d.providerProjectId)||!/^GMAIL_[A-Z0-9_]{1,100}$/.test(d.mailboxProfileTool)||
    typeof d.mailboxProfileVersion!=='string'||! /^[A-Za-z0-9._-]{1,80}$/.test(d.mailboxProfileVersion)||!hex64.test(d.mailboxProfileSchemaDigest))return null;
  const authorityKey=pinnedKey(input.authorityPublicKeyPem,'ec'),providerKey=pinnedKey(input.providerPublicKeyPem,'ed25519');
  if(authorityKey.asymmetricKeyDetails?.namedCurve!=='prime256v1'||keyDigest(authorityKey)!==d.authorityKeySha256||keyDigest(providerKey)!==d.providerKeySha256||
    keyDigest(stageTrust)===keyDigest(providerKey))return null;
  const provider=input.provider;
  if(!provider?.sdk||typeof provider.proveBinding!=='function'||typeof provider.proveMailbox!=='function'||provider.projectId!==d.providerProjectId)return null;
  const secretKeys=[input.macKey,input.keyring?.[input.keyId],input.reviewSessionKey,input.attemptSecret];
  if(secretKeys.some(v=>!Buffer.isBuffer(v)||v.length!==32)||new Set(secretKeys.map(sha)).size!==secretKeys.length||!boundedId.test(input.keyId))return null;
  if(!input.keyring||Object.keys(input.keyring).length>5||Object.values(input.keyring).some(v=>!Buffer.isBuffer(v)||v.length!==32||secretKeys.some((key,i)=>i!==1&&key.equals(v))))return null;
  return Object.freeze({stage:Object.freeze({...d}),tls:tlsFor(input.tls,origin.hostname),authorityPublicKeyPem:input.authorityPublicKeyPem,providerKey,
    provider:Object.freeze({sdk:provider.sdk,proveBinding:provider.proveBinding,proveMailbox:provider.proveMailbox}),
    macKey:Buffer.from(input.macKey),keyring:Object.fromEntries(Object.entries(input.keyring).map(([id,key])=>[id,Buffer.from(key)])),keyId:input.keyId,
    reviewSessionKey:Buffer.from(input.reviewSessionKey),attemptSecret:Buffer.from(input.attemptSecret)});
 }catch{return null;}
}
export function stageCurrent(binding){
 if(!binding||!['test','development'].includes(process.env.NODE_ENV))return false;
 const d=binding.stage;
 return validWindow(d.issuedAt,d.expiresAt)&&config.mongodbName===d.databaseName&&sha(config.mongodbUri)===d.mongoUriSha256&&localMongo(config.mongodbUri,d.replicaSet)&&typeof config.jwtSecret==='string'&&sha(config.jwtSecret)===d.nativeJwtKeySha256;
}
export const loopbackAddress=address=>['127.0.0.1','::1','::ffff:127.0.0.1'].includes(address);
export function exactStageRequest(binding,request){
 return loopbackAddress(request.raw?.socket?.remoteAddress)&&stageCurrent(binding)&&request.protocol==='https'&&request.headers.host===binding.stage.rpId&&
  !['x-forwarded-host','x-forwarded-proto','forwarded'].some(key=>Object.hasOwn(request.headers,key));
}
const majority={readPreference:'primary',readConcern:{level:'majority'},timeoutMS:5000};
// Require a separately seeded namespace marker. No automatic adoption or creation
// of an unknown database, and no index creation/connector dispatch before proof.
export async function openLocalStageDatabase(binding){
 if(!stageCurrent(binding))throw fail();const db=await getDb(),client=db.client,d=binding.stage;
 if(!stageCurrent(binding)||db.databaseName!==d.databaseName||!(client instanceof MongoClient))throw fail();
 const target=new URL(config.mongodbUri),options=client.options;
 if(options?.directConnection!==true||options?.replicaSet!==d.replicaSet||options?.hosts?.length!==1||String(options.hosts[0])!==target.host)throw fail();
 const hello=await db.command({hello:1},{readPreference:'primary',timeoutMS:5000});
 if(hello.setName!==d.replicaSet||hello.isWritablePrimary!==true||!Number.isFinite(hello.logicalSessionTimeoutMinutes))throw fail();
 const marker=await db.collection('aimagic_staging_identity').findOne({_id:'local-stage-v1'},majority);
 if(!matchesMarker(marker,d))throw fail();
 if(!stageCurrent(binding))throw fail();return {db,client};
}
const matchesMarker=(marker,d)=>marker?.stageId===d.id&&marker.nonce===d.databaseNonce&&marker.databaseName===d.databaseName&&marker.replicaSet===d.replicaSet&&marker.purpose==='synthetic-only'&&typeof marker.maintenance==='boolean';
export async function stageMaintenance(binding,db){
 if(!stageCurrent(binding))return true;
 const marker=await db.collection('aimagic_staging_identity').findOne({_id:'local-stage-v1'},majority);
 return !stageCurrent(binding)||!matchesMarker(marker,binding.stage)||marker.maintenance!==false;
}
// A signed stage may expire between any of the route's awaited checks. Only
// this narrow SDK facade reaches the injected provider; check expiry immediately
// before invocation and reject a response arriving after expiry as uncertain.
// Ordinary/default composition never receives this facade.
export function guardStageSdk(binding){
 if(!stageCurrent(binding))throw fail();
 const raw=binding.provider.sdk;
 const method=(receiver,name,transform)=>{
  const fn=receiver?.[name];if(typeof fn!=='function')return undefined;
  return async(...args)=>{
   if(!stageCurrent(binding)||args.at(-1)?.maxRetries!==0)throw fail();
   const value=await Reflect.apply(fn,receiver,args);
   if(!stageCurrent(binding))throw fail();
   return transform?transform(value):value;
  };
 };
 const methods=(receiver,names)=>Object.fromEntries(names.flatMap(name=>{const guarded=method(receiver,name);return guarded?[[name,guarded]]:[];}));
 const wrapSession=session=>{
  if(!session||typeof session!=='object'||!stageCurrent(binding))throw fail();
  return Object.freeze({id:session.id,sessionId:session.sessionId,configVersion:session.configVersion,config:structuredClone(session.config),
   ...methods(session,['toolkits','authorize','search','update','execute','proxyExecute'])});
 };
 const facade=Object.freeze({use:method(raw,'use',wrapSession),create:method(raw,'create',wrapSession),
  connectedAccounts:Object.freeze(methods(raw?.connectedAccounts,['list'])),tools:Object.freeze(methods(raw?.tools,['getRawComposioToolBySlug','execute']))});
 if(typeof facade.use!=='function'||typeof facade.create!=='function'||typeof facade.connectedAccounts.list!=='function'||typeof facade.tools.getRawComposioToolBySlug!=='function'||typeof facade.tools.execute!=='function')throw fail();
 return facade;
}
export async function proveStageProvider(binding,scope={}){
 if(!stageCurrent(binding))throw fail();const d=binding.stage,nonce=randomBytes(32).toString('base64url');
 const mailbox=scope.purpose==='mailbox';
 if(mailbox){
  if(!exact(scope,['purpose','owner','sessionId','toolkit','accountId','connectionRevision','sessionPolicyFingerprint'])||
    !/^aimagic_[a-f0-9]{24}$/.test(scope.owner)||scope.toolkit!=='gmail'||! /^[A-Za-z0-9_-]{1,160}$/.test(scope.sessionId)||
    !/^[A-Za-z0-9_-]{1,160}$/.test(scope.accountId)||typeof scope.connectionRevision!=='string'||!scope.connectionRevision||scope.connectionRevision.length>160||/[\x00-\x1f]/.test(scope.connectionRevision)||!hex64.test(scope.sessionPolicyFingerprint))throw fail();
 }else if(!exact(scope,['purpose','sdkContract'])||scope.purpose!=='project-binding'||scope.sdkContract!=='composio-0.33')throw fail();
 // The independent proof signer receives only a frozen challenge containing
 // bounded primitive verification metadata. Neither the raw SDK nor the
 // guarded transport is passed as an argument or method receiver. The signer
 // cannot borrow this server's mutation, connection or generic read authority.
 const expected=Object.freeze({...scope,stageId:d.id,providerProjectId:d.providerProjectId,issuer:d.issuer,nonce,profileTool:d.mailboxProfileTool,profileVersion:d.mailboxProfileVersion,profileSchemaDigest:d.mailboxProfileSchemaDigest});
 const signer=mailbox?binding.provider.proveMailbox:binding.provider.proveBinding;
 const response=await Reflect.apply(signer,undefined,[expected]);
 const claim=response?.claim,keys=[...Object.keys(expected),'issuedAt','expiresAt',...(mailbox?['email']:[])];
 if(!stageCurrent(binding)||!exact(claim,keys)||!Object.entries(expected).every(([k,v])=>claim[k]===v)||!validWindow(claim.issuedAt,claim.expiresAt)||claim.expiresAt-claim.issuedAt>60_000||!verifySigned(binding.providerKey,claim,response.signature))throw fail();
 if(mailbox&&(!/^[A-Za-z0-9.!#$%&'*+/=?^_{}|~-]{1,128}@[A-Za-z0-9.-]{1,190}$/.test(claim.email)||!claim.email.toLowerCase().endsWith('.invalid')))throw fail();
 return claim;
}
export async function reauthorizeStageInstallation(binding,db,p){
 if(!stageCurrent(binding)||p?.product!=='flow'||p.owner!=='aimagic_'+p.accountId||! /^[a-f0-9]{24}$/.test(p.accountId)||! p.installationId||p.sessionEpoch!==p.installationId)return null;
 const [install,user]=await Promise.all([
  db.collection('installations').findOne({installation_id:p.installationId,account_id:p.accountId,product:'flow',state:'active',revoked_at:null},majority),
  db.collection('users').findOne({_id:new ObjectId(p.accountId),status:'active'},majority)
 ]);
 if(!stageCurrent(binding)||!install||!user||user.deleted_at||typeof user.email!=='string'||!user.email.toLowerCase().endsWith('.invalid')||install.account_email!==user.email.toLowerCase())return null;
 return Object.freeze({owner:p.owner,accountId:p.accountId,installationId:p.installationId,sessionEpoch:p.sessionEpoch,product:'flow'});
}
