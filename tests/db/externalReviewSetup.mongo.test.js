import Fastify from 'fastify';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {createHash,createHmac,generateKeyPairSync,randomBytes,randomUUID,sign} from 'node:crypto';
import {MongoClient,ObjectId} from 'mongodb';
import {createIndependentReviewAuthority} from '../../src/services/composioReviewEnrollment.js';
import {createReviewBrowserStore} from '../../src/db/composioReviewBrowser.js';
import {createExternalReviewSetup,externalReviewSetupRoutes,EXTERNAL_REVIEW_SETUP_PATH as base} from '../../src/services/externalReviewSetup.js';
const uri=process.env.GATEWAY_TEST_ACTION_MONGO_URL;
const origin='https://review.setup.fixture.invalid',rpId='review.setup.fixture.invalid',stageId=randomUUID().replaceAll('-',''),issuer='https://authority.fixture.invalid',audience='review-setup-fixture';
const authKeys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const authority=createIndependentReviewAuthority({issuer,audience,publicKeyPem:authKeys.publicKey.export({type:'spki',format:'pem'})});
const sha=x=>createHash('sha256').update(x).digest();
const token=()=>randomBytes(32).toString('base64url');
const header=(m,n)=>n<24?Buffer.from([(m<<5)|n]):n<=255?Buffer.from([(m<<5)|24,n]):Buffer.from([(m<<5)|25,n>>8,n&255]);
const cbor=v=>typeof v==='number'?header(v>=0?0:1,v>=0?v:-1-v):typeof v==='string'?Buffer.concat([header(3,Buffer.byteLength(v)),Buffer.from(v)]):Buffer.isBuffer(v)?Buffer.concat([header(2,v.length),v]):Buffer.concat([header(5,v.size),...[...v].flatMap(([k,x])=>[cbor(k),cbor(x)])]);
const identity=()=>({accountId:String(new ObjectId()),installId:randomUUID(),subject:token(),id:token(),keys:generateKeyPairSync('ec',{namedCurve:'prime256v1'})});
const A=identity(),B=identity(),R=identity();
function signedBootstrap(account,nonce,purpose,now,over={}){const body={iss:issuer,aud:audience,sub:account.subject,accountId:account.accountId,purpose,nonce,origin,stageId,iat:Math.floor(now/1000),exp:Math.floor(now/1000)+180,jti:token(),assurance:'independent-human-verified-v1',...over};const p=Buffer.from(JSON.stringify({alg:'ES256',typ:'aimagic-review-bootstrap+jwt'})).toString('base64url')+'.'+Buffer.from(JSON.stringify(body)).toString('base64url');return p+'.'+sign('sha256',Buffer.from(p),{key:authKeys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');}
function registration(account,challenge,{flags=0x45,clientOrigin=origin}={}){const id=Buffer.from(account.id,'base64url'),data=Buffer.alloc(55);sha(rpId).copy(data);data[32]=flags;data.writeUInt16BE(id.length,53);const key=account.keys.publicKey.export({format:'jwk'}),cose=cbor(new Map([[1,2],[3,-7],[-1,1],[-2,Buffer.from(key.x,'base64url')],[-3,Buffer.from(key.y,'base64url')]]));const att=cbor(new Map([['fmt','none'],['authData',Buffer.concat([data,id,cose])],['attStmt',new Map()]]));return {id:account.id,rawId:account.id,type:'public-key',response:{clientDataJSON:Buffer.from(JSON.stringify({type:'webauthn.create',challenge,origin:clientOrigin,crossOrigin:false})).toString('base64url'),attestationObject:att.toString('base64url')}};}
function assertion(account,challenge,{flags=5,userHandle=account.userHandle,clientOrigin=origin,count=0}={}){const clientData=Buffer.from(JSON.stringify({type:'webauthn.get',challenge,origin:clientOrigin,crossOrigin:false})),data=Buffer.alloc(37);sha(rpId).copy(data);data[32]=flags;data.writeUInt32BE(count,33);return {id:account.id,rawId:account.id,type:'public-key',response:{clientDataJSON:clientData.toString('base64url'),authenticatorData:data.toString('base64url'),signature:sign('sha256',Buffer.concat([data,sha(clientData)]),account.keys.privateKey).toString('base64url'),userHandle}};}

const b64hex=v=>Buffer.from(v,'hex').toString('base64url');
const principal=a=>({owner:'aimagic_'+a.accountId,accountId:a.accountId,installationId:a.installId,sessionEpoch:a.installId,product:'flow'});
const source={kind:'connection',sourceRef:randomUUID(),sourceRevision:1};
const nativeReq=a=>({protocol:'https',headers:{authorization:'Bearer '+a.installId},query:{}});
const request=(session,method='GET')=>({method,protocol:'https',headers:{host:rpId,origin,'sec-fetch-site':'same-origin',cookie:'__Host-aimagic-review='+session.raw},query:{}});
describe('external setup is unmounted and absent trust fails closed',()=>{
 it('default and forged route adapters disclose no setup data',async()=>{const app=Fastify();await app.register(externalReviewSetupRoutes,{setup:{reviewOrigin:origin}});try{expect((await app.inject({method:'GET',url:base+'/'+token()})).statusCode).toBe(503);await expect(createExternalReviewSetup()).rejects.toMatchObject({code:'ACTION_SECURITY_UNAVAILABLE'});}finally{await app.close();}});
});
describe.skipIf(!uri)('actual disposable Mongo independently verified browser setup',()=>{
 let client,db,store,setup,app,clock=Date.now(),aSession,bSession,trustEnabled=true,sourceRev=1;
 const current=new Map([[A.accountId,principal(A)],[B.accountId,principal(B)]]);
 const reviewSessionKey=randomBytes(32),continuationKey=randomBytes(32);
 const descriptor=Object.freeze({v:1,realm:'local-fixture',projectId:'fixture-project',reviewOrigin:origin,rpId,authorityIssuer:issuer,authorityAudience:audience,authorityKeySha256:authority.publicKeyFingerprint,issuedAtMs:clock,expiresAtMs:clock+60*60_000,toolkits:[]});
 const trust=Object.freeze({descriptor,isCurrent:()=>trustEnabled&&clock<descriptor.expiresAtMs});
 const setupInput={trust,authority,reviewSessionKey,continuationKey,now:()=>clock,authorizeNative:async req=>req.headers.authorization==='Bearer '+A.installId?current.get(A.accountId):req.headers.authorization==='Bearer '+B.installId?current.get(B.accountId):null,reauthorizeInstallation:async p=>current.get(p.accountId),resolveSource:async(_p,s)=>s.sourceRef===source.sourceRef&&s.sourceRevision===sourceRev?s:null};
 async function enroll(a){
  const flow=await store.begin('enroll'),proof=signedBootstrap(a,flow.challenge,'enroll',clock);
  expect(await setup.verifyBootstrap({principal:principal(a),proof,nonce:flow.challenge,purpose:'enroll'})).toMatchObject({verified:true});
  const boot=await store.bootstrap({raw:flow.raw,csrf:flow.csrf,proof});a.userHandle=boot.user.id;
  const reg=await store.register({raw:flow.raw,csrf:flow.csrf,credential:registration(a,boot.challenge)});
  return store.confirmEnrollment({raw:flow.raw,csrf:flow.csrf,assertion:assertion(a,reg.challenge)});
 }
 async function login(a){const flow=await store.begin('login');return store.login({raw:flow.raw,csrf:flow.csrf,assertion:assertion(a,flow.challenge)});}
 beforeAll(async()=>{
  if(!/^mongodb:\/\/127\.0\.0\.1:37151\/\?replicaSet=qa14&directConnection=true$/.test(uri))throw Error('Only approved disposable local replica permitted');
  client=new MongoClient(uri);await client.connect();db=client.db('aimagic_stage_'+stageId);
  await db.collection('users').insertMany([A,B].map(a=>({_id:new ObjectId(a.accountId),status:'active',email:'fixture-'+a.accountId+'@example.invalid'})));
  await db.collection('aimagic_staging_identity').insertOne({_id:'external-review-setup-v1',purpose:'synthetic-only',projectId:descriptor.projectId,stageId});
  store=await createReviewBrowserStore({db,client,stageId,reviewOrigin:origin,rpId,authority,reviewSessionKey,stageCurrent:()=>trust.isCurrent(),now:()=>clock});
  await db.collection('composio_external_review_holders').insertMany([A,B].map(a=>({_id:a.accountId,...store.scope,status:'active',issuer,verification:'independent-holder-v1',subjectDigest:createHmac('sha256',reviewSessionKey).update(JSON.stringify([stageId,origin,rpId,'authority-subject-v1',[issuer,a.subject]])).digest('hex'),proofDigest:createHash('sha256').update('synthetic audited holder '+a.accountId).digest('hex'),verifiedAt:new Date(clock)})));
  setup=await createExternalReviewSetup({...setupInput,db,client,reviewStore:store});
  aSession=await enroll(A);bSession=await enroll(B);
  // Local injection models the TLS property; no listener, proxy or network
  // is opened. Actual independent WebAuthn and Mongo checks are unchanged.
  app=Fastify();app.addHook('onRequest',async req=>{req.raw.socket.encrypted=true;});await app.register(externalReviewSetupRoutes,{setup});
 });
 afterAll(async()=>{await app?.close();if(db?.databaseName==='aimagic_stage_'+stageId)await db.dropDatabase();await client?.close();});
 it('rejects independently signed but unbound subject and wrong CID; exact owner session only',async()=>{
  const nonce=token();await expect(setup.verifyBootstrap({principal:principal(A),proof:signedBootstrap({...A,subject:token()},nonce,'enroll',clock),nonce,purpose:'enroll'})).rejects.toMatchObject({code:'ACTION_REVIEW_SESSION_REQUIRED'});
  await expect(setup.verifyBootstrap({principal:principal(A),proof:signedBootstrap(B,nonce,'enroll',clock),nonce,purpose:'enroll'})).rejects.toMatchObject({code:'ACTION_REVIEW_SESSION_REQUIRED'});
  const ctx={phase:'setup-get',principal:principal(A),attemptId:randomUUID(),setupHandle:token()};
  const good=await setup.authorizeBrowser(request(aSession),ctx);expect(good).toMatchObject({principal:principal(A),csrfToken:b64hex(aSession.csrf)});expect(good.browserSessionRef).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(JSON.stringify(good)).not.toContain(aSession.raw);
  expect(await setup.authorizeBrowser(request(bSession),ctx)).toBeNull();
  expect(await setup.authorizeBrowser(request(aSession),{...ctx,principal:undefined})).toBeNull();
  expect(await setup.authorizeBrowser(request(aSession,'POST'),ctx)).toBeNull();
  expect(await setup.authorizeBrowser(request(aSession,'POST'),{...ctx,phase:'setup-post',csrf:b64hex(bSession.csrf)})).toBeNull();
  expect(await setup.authorizeBrowser(request(aSession,'POST'),{...ctx,phase:'setup-post',csrf:good.csrfToken})).toEqual(good);
  expect(await setup.authorizeBrowser({...request(aSession),headers:{...request(aSession).headers,authorization:'Bearer fixture'}},ctx)).toBeNull();
 });
 it('neutral browser landing and one-use same-browser continuation, no action details or execution',async()=>{
  const started=await setup.beginNative(nativeReq(A),source);
  await expect(setup.beginNative(nativeReq(A),source)).rejects.toThrow();
  expect(started).toMatchObject({state:'setup_required'});expect(JSON.stringify(started)).not.toContain(A.accountId);expect(JSON.stringify(started)).not.toContain(source.sourceRef);
  const get=ref=>app.inject({method:'GET',url:base+'/'+ref,headers:{host:rpId,'sec-fetch-site':'none'}});
  const p=await get(started.intentRef),other=await get(token());expect(p.statusCode).toBe(200);expect(p.body).toBe(other.body);expect(p.body).not.toContain(A.accountId);expect(p.body).not.toContain(source.sourceRef);
  expect((await app.inject({method:'GET',url:base+'/'+started.intentRef,headers:{host:rpId,authorization:'Bearer fixture'}})).statusCode).toBe(403);
  await expect(setup.beginBrowser(request(bSession,'POST'),{intentRef:started.intentRef,csrfToken:b64hex(bSession.csrf)})).rejects.toThrow();
  const ready=await setup.beginBrowser(request(aSession,'POST'),{intentRef:started.intentRef,csrfToken:b64hex(aSession.csrf)});
  const args={intentRef:started.intentRef,nonce:ready.nonce,csrfToken:b64hex(aSession.csrf)};
  await expect(setup.redeem(request(bSession,'POST'),{...args,csrfToken:b64hex(bSession.csrf)})).rejects.toThrow();
  const settled=await Promise.allSettled([setup.redeem(request(aSession,'POST'),args),setup.redeem(request(aSession,'POST'),args)]);
  expect(settled.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(settled.find(r=>r.status==='fulfilled').value).toMatchObject({state:'verified',principal:principal(A),source});
  expect(await db.collection('composio_external_review_setup').countDocuments({state:'CONSUMED'})).toBe(1);
 });
 it('fresh same-account browser session, source revision, native replacement and revoked holder deny continuation',async()=>{
  source.sourceRevision=2;sourceRev=2;
  const started=await setup.beginNative(nativeReq(A),source),ready=await setup.beginBrowser(request(aSession,'POST'),{intentRef:started.intentRef,csrfToken:b64hex(aSession.csrf)});
  const old=aSession;aSession=await login(A);
  const args={intentRef:started.intentRef,nonce:ready.nonce,csrfToken:b64hex(aSession.csrf)};
  await expect(setup.redeem(request(aSession,'POST'),args)).rejects.toThrow();
  sourceRev=3;await expect(setup.redeem(request(old,'POST'),{...args,csrfToken:b64hex(old.csrf)})).rejects.toThrow();sourceRev=2;
  current.set(A.accountId,{...principal(A),installationId:randomUUID(),sessionEpoch:'retired'});
  await expect(setup.redeem(request(old,'POST'),{...args,csrfToken:b64hex(old.csrf)})).rejects.toThrow();current.set(A.accountId,principal(A));
  await db.collection('composio_external_review_holders').updateOne({_id:A.accountId},{$set:{status:'revoked'}});
  expect(await setup.authorizeBrowser(request(old),{phase:'callback-get',principal:principal(A),attemptId:randomUUID()})).toBeNull();
  await expect(setup.redeem(request(old,'POST'),{...args,csrfToken:b64hex(old.csrf)})).rejects.toThrow();
  await db.collection('composio_external_review_holders').updateOne({_id:A.accountId},{$set:{status:'active'}});
  await store.logout({raw:old.raw,csrf:old.csrf});
  await expect(setup.redeem(request(old,'POST'),{...args,csrfToken:b64hex(old.csrf)})).rejects.toThrow();
  expect(await db.collection('composio_external_review_setup').countDocuments({state:'CONSUMED'})).toBe(1);
 });

 it('actual neutral browser POST routes return only a setup nonce and status, no private source or grant',async()=>{
  source.sourceRevision=3;sourceRev=3;
  const started=await setup.beginNative(nativeReq(A),source);
  const headers={host:rpId,origin,'sec-fetch-site':'same-origin',cookie:'__Host-aimagic-review='+aSession.raw};
  const post=(suffix,body)=>app.inject({method:'POST',url:base+'/'+started.intentRef+suffix,headers,payload:body});
  const begin=await post('/begin',{csrfToken:b64hex(aSession.csrf)});
  expect(begin.statusCode).toBe(200);expect(Object.keys(begin.json()).sort()).toEqual(['expiresAtMs','nonce','v']);
  expect(begin.body).not.toContain(A.accountId);expect(begin.body).not.toContain(source.sourceRef);
  const body={nonce:begin.json().nonce,csrfToken:b64hex(aSession.csrf)};
  const result=await post('/continue',body);expect(result.statusCode).toBe(200);expect(result.json()).toEqual({state:'verified'});
  expect((await post('/continue',body)).statusCode).toBe(403);
  expect((await post('/continue',{...body,accountId:A.accountId})).statusCode).toBe(403);
 });
});
