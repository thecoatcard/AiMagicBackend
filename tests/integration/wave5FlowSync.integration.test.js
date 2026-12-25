import {afterAll,beforeAll,describe,it,expect} from 'vitest';
import {MongoClient,ObjectId} from 'mongodb';
import {generateKeyPairSync,sign,randomUUID,randomBytes,createCipheriv,createDecipheriv} from 'node:crypto';
import Fastify from 'fastify';
import {createLocalFlowSyncStore} from '../../src/db/flowSync.js';
import {flowSyncFixtureRoutes} from '../../src/routes/flowSync.js';
import {wireBytes,wireHash,deviceFingerprint,eventDigest,nextHead} from '../../src/sync/flowSyncWire.js';
const mongoUri=process.env.GATEWAY_TEST_ACTION_MONGO_URL,local=/^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=qa14&directConnection=true$/.test(mongoUri??'');
const issuer='https://sync-fixture.invalid';
const b64=n=>randomBytes(n).toString('base64url'),spki=key=>key.export({type:'spki',format:'der'}).toString('base64url');
const signing=(k,d,v)=>sign(null,wireBytes(d,v),k).toString('base64url');
const device=()=>{const sign=generateKeyPairSync('ed25519'),enc=generateKeyPairSync('x25519');return {m:[randomUUID(),randomUUID(),spki(sign.publicKey),spki(enc.publicKey)],private:sign.privateKey};};
const createRequest=(S,d,path,epochs,body,nonce=randomUUID())=>{const r=[1,'POST','/v1/sync-fixture/'+path,S,d.m[1],d.m[0],...epochs,nonce,Date.now()+30000,wireHash('request-body',body)];return[r,signing(d.private,'request',r),body];};
const fixtureDataKey=randomBytes(32);
const note=(S,d,epochs,head,id=randomUUID(),rev=0,parent=null,kind='put',op=randomUUID(),nonce=b64(12))=>{const H=[1,S,d.m[1],d.m[0],...epochs,op,id,kind,rev,parent,...head],cipher=createCipheriv('aes-256-gcm',fixtureDataKey,Buffer.from(nonce,'base64url'));cipher.setAAD(Buffer.from(JSON.stringify(H)));const payload=Buffer.concat([cipher.update(JSON.stringify([1,'Synthetic note only',1234])),cipher.final()]).toString('base64url'),E=[H,nonce,payload,cipher.getAuthTag().toString('base64url')];return[...E,signing(d.private,'note-op',E)];};
const wrap=(S,epochs,d)=>[1,S,...epochs,d.m[0],deviceFingerprint(d.m),randomUUID(),spki(generateKeyPairSync('x25519').publicKey),b64(32),b64(12),b64(32),b64(16)];
const control=(S,d,epochs,head,kind,next,target,members,wraps,challenge=null,proof=null)=>{const C=[1,S,d.m[1],d.m[0],...epochs,randomUUID(),kind,...head,...next,target.m[0],challenge,members,wraps,proof];return[C,signing(d.private,'membership',C)];};
const order=ms=>[...ms].sort((a,b)=>a[0]<b[0]?-1:1);
describe.skipIf(!local)('local synthetic note sync Fastify and disposable Mongo replica',()=>{
 const namespace=randomUUID(),dbName='flow_wave5_sync_'+namespace.replaceAll('-','');let mongo,db,store,app;let authOverride=null;const a=device(),b=device(),c=device(),foreign=device(),account='a'.repeat(24),other='b'.repeat(24),S=[issuer,account,'flow',randomUUID(),'note'],email='synthetic@example.invalid',principals=new Map();
 const p=(d,accountId=account)=>({valid:true,verifiedAccountId:accountId,accountId,product:'flow',installationId:d.m[1],email,sessionVersion:'v2',role:'user'});
 beforeAll(async()=>{
  mongo=await MongoClient.connect(mongoUri);db=mongo.db(dbName);
  await db.collection('users').insertMany([{_id:new ObjectId(account),email,status:'active',deleted_at:null},{_id:new ObjectId(other),email,status:'active',deleted_at:null}]);
  for(const d of [a,b,c,foreign]){const principal=p(d,d===foreign?other:account);principals.set(d.m[0],principal);await db.collection('installations').insertOne({installation_id:d.m[1],account_id:principal.accountId,account_email:email,product:'flow',state:'active',revoked_at:null});}
  store=createLocalFlowSyncStore({db,namespace,issuer});expect(store).not.toBeNull();expect(await store.initialize()).toBe(true);
  const G=[1,S,a.m,1,1,1];await store.seedGenesis(p(a),G,signing(a.private,'genesis',G));
  app=Fastify();app.addHook('preHandler',async req=>{req.user=principals.get(req.headers.authorization?.slice(7));});await app.register(flowSyncFixtureRoutes,{store,validateIdentity:async token=>authOverride?authOverride(token):principals.get(token)});
 });
 afterAll(async()=>{await app?.close();if(db?.databaseName===dbName)await db.dropDatabase();await mongo?.close();});
 const call=(d,path,epochs,body,{request=null,token=d.m[0]}={})=>app.inject({method:'POST',url:'/v1/sync-fixture/'+path,headers:{authorization:'Bearer '+token},payload:request??createRequest(S,d,path,epochs,body)});
 it('default unavailable and exact remote fixture never connected',async()=>{const missing=Fastify();try{await missing.register(flowSyncFixtureRoutes);expect((await missing.inject({method:'POST',url:'/v1/sync-fixture/status',payload:[]})).statusCode).toBe(503);}finally{await missing.close();}const remote=new MongoClient('mongodb://remote.invalid:27017/?replicaSet=bad&directConnection=true');expect(createLocalFlowSyncStore({db:remote.db(dbName),namespace,issuer})).toBeNull();expect(remote.topology).toBeUndefined();await remote.close();});
 it('one-use proofs, exact receipt, shared ciphertext chain, conflicts, tombstone and revoke boundaries',async()=>{
  const e1=[1,1,1],genesis=wireHash('genesis',[1,S,a.m,1,1,1]),head0=[0,genesis];
  expect((await call(foreign,'status',e1,[])).statusCode).toBe(401);expect((await call(b,'status',e1,[])).statusCode).toBe(403);
  const statusReq=createRequest(S,a,'status',e1,[]),status=await call(a,'status',e1,[],{request:statusReq});expect(status.json()).toEqual([1,S,...e1,...head0,true,false]);expect((await call(a,'status',e1,[],{request:statusReq})).json().code).toBe('SYNC_REPLAY');
  const challengeId=randomUUID(),secret=b64(32),P=[1,S,challengeId,a.m,b.m,...e1,...head0,Date.now()+120000,wireHash('pair-secret',[challengeId,secret]),wrap(S,e1,b)];
  expect((await call(a,'pair/start',e1,P)).json()).toEqual([1,challengeId,'started']);
  const proof=signing(b.private,'pair-proof',[P,secret]);expect((await call(b,'pair/prove',e1,[P,b64(32),proof])).statusCode).toBe(400);
  expect((await call(b,'pair/prove',e1,[P,secret,proof])).json()).toEqual([1,challengeId,'proved']);
  const item=await db.collection('flow_sync_pairs').findOne({vaultId:{$exists:true},state:'proved'});expect(JSON.stringify(item)).not.toContain(secret);
  const approval=signing(a.private,'pair-approve',P),pd=wireHash('pair-proof-record',[P,wireHash('pair-proof',[P,secret]),proof,approval]);expect((await call(a,'pair/confirm',e1,[P,approval])).json()).toEqual([1,challengeId,'confirmed',pd]);
  const e2=[1,2,1],enroll=control(S,a,e1,head0,'enroll',e2,b,order([a.m,b.m]),[wrap(S,e2,b)],challengeId,pd);const enrol=await call(a,'pair/finish',e1,[challengeId,enroll]);expect(enrol.statusCode).toBe(200);const h1=[1,nextHead(genesis,1,enroll)];expect(enrol.json().slice(4,6)).toEqual(h1);expect(await db.collection('flow_sync_pairs').countDocuments()).toBe(0);const hinted=await call(b,'status',e1,[]);expect(hinted.json()).toEqual([1,S,...e2,...h1,true,false]);expect((await call(b,'status',[1,99,1],[])).statusCode).toBe(409);
  const first=note(S,a,e2,h1),second=note(S,b,e2,h1);const parallel=await Promise.all([call(a,'push',e2,first),call(b,'push',e2,second)]);expect(parallel.map(r=>r.statusCode).sort()).toEqual([200,409]);const winner=parallel[0].statusCode===200?{d:a,event:first,r:parallel[0].json()}:{d:b,event:second,r:parallel[1].json()};const h2=winner.r.slice(4,6),rid=winner.event[0][8],digest=eventDigest(winner.event),op=winner.event[0][7];
  expect((await call(winner.d,'push',e2,winner.event)).json()).toEqual(winner.r);expect((await call(winner.d,'receipt',e2,[op,wireHash('request-body',winner.event)])).json()).toEqual(winner.r);
  expect((await call(winner.d,'receipt',e2,[op,'f'.repeat(64)])).statusCode).toBe(409);expect((await call(a,'receipt',e2,[randomUUID(),'b'.repeat(64)])).json()).toBe('UNKNOWN');
  const restarted=createLocalFlowSyncStore({db,namespace,issuer});expect(await restarted.initialize()).toBe(true);expect(await restarted.execute(p(winner.d),createRequest(S,winner.d,'receipt',e2,[op,wireHash('request-body',winner.event)]))).toEqual(winner.r);
  const duplicateNonce=note(S,winner.d,e2,h2,randomUUID(),0,null,'put',randomUUID(),winner.event[1]);expect((await call(winner.d,'push',e2,duplicateNonce)).json().code).toBe('SYNC_NONCE_REUSE');
  let authChecks=0;authOverride=t=>++authChecks===1?principals.get(t):p(foreign,other);const suppressed=await call(b,'pull',e2,[0,genesis,16]);authOverride=null;expect(suppressed.statusCode).toBe(401);expect(suppressed.json()).toEqual({code:'SYNC_IDENTITY_CHANGED'});
  const page=(await call(b,'pull',e2,[0,genesis,16])).json();expect(page[4].length).toBe(2);expect(page.slice(5,7)).toEqual(h2);const encrypted=page[4][1][3],decipher=createDecipheriv('aes-256-gcm',fixtureDataKey,Buffer.from(encrypted[1],'base64url'));decipher.setAAD(Buffer.from(JSON.stringify(encrypted[0])));decipher.setAuthTag(Buffer.from(encrypted[3],'base64url'));expect(JSON.parse(Buffer.concat([decipher.update(Buffer.from(encrypted[2],'base64url')),decipher.final()]).toString())).toEqual([1,'Synthetic note only',1234]);expect(JSON.stringify(await db.collection('flow_sync_events').find({}).toArray())).not.toContain('Synthetic note only');expect((await call(b,'pull',e2,[0,'f'.repeat(64),16])).statusCode).toBe(409);
  const del=note(S,winner.d,e2,h2,rid,1,digest,'delete'),deleted=await call(winner.d,'push',e2,del);expect(deleted.statusCode).toBe(200);const h3=deleted.json().slice(4,6);expect((await call(a,'push',e2,note(S,a,e2,h3,rid,2,eventDigest(del)))).statusCode).toBe(409);
  await db.collection('installations').updateOne({installation_id:b.m[1]},{$set:{state:'revoked',revoked_at:new Date()}});expect((await call(b,'status',e2,[])).statusCode).toBe(401);
  expect((await call(a,'push',e2,note(S,a,e2,h3))).json().code).toBe('SYNC_ROTATION_REQUIRED');expect((await call(a,'status',e2,[])).json()[8]).toBe(true);
  const e3=[1,3,2],revocation=control(S,a,e2,h3,'revoke',e3,b,[a.m],[wrap(S,e3,a)]),revoked=await call(a,'control',e2,revocation);expect(revoked.statusCode).toBe(200);const h4=revoked.json().slice(4,6);const finalPut=await call(a,'push',e3,note(S,a,e3,h4));expect(finalPut.statusCode).toBe(200);expect((await call(b,'pull',e3,[0,genesis,16])).statusCode).toBe(401);
  const lateP=[1,S,randomUUID(),a.m,c.m,...e3,...finalPut.json().slice(4,6),Date.now()+120000,wireHash('pair-secret',[randomUUID(),b64(32)]),wrap(S,e3,c)];expect((await call(a,'pair/start',e3,lateP)).statusCode).toBe(409);
  const withdraw=control(S,a,e3,finalPut.json().slice(4,6),'withdraw',[2,3,2],a,[a.m],[]);const withdrawn=await call(a,'control',e3,withdraw);expect(withdrawn.statusCode).toBe(200);expect((await call(a,'pull',[2,3,2],[0,genesis,16])).statusCode).toBe(403);expect((await call(a,'receipt',e3,[withdraw[0][7],wireHash('request-body',withdraw)])).json()).toEqual(withdrawn.json());expect((await call(a,'receipt',e3,[op,wireHash('request-body',winner.event)])).statusCode).toBe(403);
  await expect(store.purgeRetiredFixture(account)).rejects.toMatchObject({syncCode:'SYNC_RETIREMENT_UNVERIFIED'});
  const session=mongo.startSession();try{await session.withTransaction(async()=>{await db.collection('users').deleteOne({_id:new ObjectId(account)},{session});await db.collection('installations').updateMany({account_id:account},{$set:{state:'revoked',revoked_at:new Date()}},{session});expect(await store.retireInSession(account,session)).toBe(true);},{writeConcern:{w:'majority'}});}finally{await session.endSession();}
  expect(await store.purgeRetiredFixture(account)).toBe(true);expect(await db.collection('flow_sync_events').countDocuments()).toBe(0);expect(await db.collection('flow_sync_vaults').countDocuments({accountId:account,enabled:false})).toBe(1);expect((await call(a,'status',e3,[])).statusCode).toBe(401);expect((await call(foreign,'status',e3,[])).statusCode).toBe(401);

 });
});
