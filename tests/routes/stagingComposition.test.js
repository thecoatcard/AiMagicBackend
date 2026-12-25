import {describe,it,expect} from 'vitest';
import {serializeRequestForLog} from '../../src/logging/requestSerializer.js';
import {buildServer} from '../../src/server.js';

describe('Stage1 actual server composition default controls',()=>{
 it('has an explicit disabled staging-capabilities route without configured authority',async()=>{
  const server=buildServer();try{
   const res=await server.inject({method:'GET',url:'/v1/composio/staging-capabilities',headers:{host:'stage.fixture.invalid'}});
   expect(res.statusCode).toBe(503);expect(res.json().code).toBe('COMPOSIO_STAGING_UNAVAILABLE');
   const action=await server.inject({method:'POST',url:'/v2/composio/actions/prepare',payload:{clientActionId:'fixture',tool:'GMAIL_SEND_EMAIL',arguments:{}}});
   expect(action.statusCode).toBe(503);expect(action.json().code).toBe('ACTION_SECURITY_UNAVAILABLE');
  }finally{await server.close();}
 });
 it('redacts every callback correlation and query, review path and auth query',()=>{
  for(const url of ['/v2/composio/connection/callback/private-correlation?code=private-code&state=private-state','/v2/composio/actions/review/private-action?secret=private-query','/v2/composio/review-auth?assertion=private-proof']){
   const serialized=JSON.stringify(serializeRequestForLog({method:'GET',url,headers:{host:'stage.fixture.invalid'}}));
   expect(serialized).not.toContain('private-');
  }
 });
});
import {config} from '../../src/config.js';
import {verifyLocalStageBootstrap,exactStageRequest,proveStageProvider} from '../../src/services/localStagingTrust.js';
import {localStageFixture,fixtureTls} from '../helpers/localStageFixture.js';
import {randomBytes} from 'node:crypto';

it('only signed exact local stage descriptor, key separation, strong JWT, TLS SAN and project proof enable the boundary',async()=>{
 const old={mongodbName:config.mongodbName,mongodbUri:config.mongodbUri,jwtSecret:config.jwtSecret};
 const env=process.env.NODE_ENV;
 try{
  config.mongodbName='aimagic_stage_guardtest';config.mongodbUri='mongodb://127.0.0.1:37151/?replicaSet=rs0&directConnection=true';config.jwtSecret=randomBytes(48).toString('hex');
  const fixture=localStageFixture({dbName:config.mongodbName,uri:config.mongodbUri,replicaSet:'rs0',jwtSecret:config.jwtSecret});
  const binding=verifyLocalStageBootstrap(fixture.input);expect(binding?.stage.id).toBe('guardtest');
  expect(exactStageRequest(binding,{raw:{socket:{remoteAddress:'127.0.0.1'}},protocol:'https',headers:{host:fixture.descriptor.rpId}})).toBe(true);
  for(const headers of [{host:'attacker.invalid'},{host:fixture.descriptor.rpId,'x-forwarded-proto':'https'},{host:fixture.descriptor.rpId,forwarded:''}])expect(exactStageRequest(binding,{raw:{socket:{remoteAddress:'127.0.0.1'}},protocol:'https',headers})).toBe(false);
  expect(exactStageRequest(binding,{raw:{socket:{remoteAddress:'127.0.0.1'}},protocol:'http',headers:{host:fixture.descriptor.rpId}})).toBe(false);
  expect(exactStageRequest(binding,{raw:{socket:{remoteAddress:'192.168.1.22'}},protocol:'https',headers:{host:fixture.descriptor.rpId}})).toBe(false);
  for(const invalid of [undefined,{enabled:true},{...fixture.input,signature:'invalid'},fixture.resign({rpId:'invalid'}),fixture.resign({reviewOrigin:'https://other.invalid'}),fixture.resign({databaseName:'keymanagement'}),fixture.resign({expiresAt:Date.now()-1}),fixture.resign({providerKeySha256:'e'.repeat(64)}),{...fixture.input,tls:fixtureTls('wrong.invalid')},{...fixture.input,attemptSecret:fixture.input.macKey},{...fixture.input,provider:{...fixture.input.provider,projectId:'wrong'}}])expect(verifyLocalStageBootstrap(invalid)).toBeNull();
  expect((await proveStageProvider(binding,{purpose:'project-binding',sdkContract:'composio-0.33'})).providerProjectId).toBe(fixture.descriptor.providerProjectId);
  const bad=verifyLocalStageBootstrap({...fixture.input,provider:{...fixture.input.provider,proveBinding:async scope=>fixture.proof({...scope,providerProjectId:'attacker'})}});
  await expect(proveStageProvider(bad,{purpose:'project-binding'})).rejects.toThrow('Local staging security');
  process.env.NODE_ENV='production';expect(verifyLocalStageBootstrap(fixture.input)).toBeNull();
 }finally{Object.assign(config,old);process.env.NODE_ENV=env;}
});

it('explicit invalid staging never falls through to default auth, connected reads or generation',async()=>{
 const server=buildServer({staging:{enabled:true}});try{
  await expect(server.listen({port:0,host:'0.0.0.0'})).rejects.toThrow('loopback');
  await expect(server.listen({port:0,host:'192.168.1.22'})).rejects.toThrow('loopback');
  for(const url of ['/v1/composio/staging-capabilities','/v2/composio/actions/prepare','/v1/composio/connect-attempt','/auth/v2/installations/session','/v1/ai/stream']){
   const res=await server.inject({method:url.endsWith('capabilities')?'GET':'POST',url,headers:{authorization:'Bearer fixture-invalid'}});
   expect([404,503]).toContain(res.statusCode);
  }
 }finally{await server.close();}
});
import jwt from 'jsonwebtoken';
import {request as httpsRequest} from 'node:https';
import {MongoClient,ObjectId} from 'mongodb';
import {closeDb,getDb} from '../../src/db/client.js';

const uri=process.env.STAGE1_MONGO_TEST_URL;
const call=(server,tls,host,path,{method='GET',token,headers={},body}={})=>new Promise((resolve,reject)=>{
 const data=body===undefined?undefined:JSON.stringify(body);
 const req=httpsRequest({hostname:'127.0.0.1',port:server.server.address().port,servername:host,ca:tls.cert,method,path,headers:{host,...(token&&{authorization:'Bearer '+token}),...(data&&{'content-type':'application/json','content-length':Buffer.byteLength(data)}),...headers}},res=>{
  let raw='';res.setEncoding('utf8');res.on('data',chunk=>raw+=chunk);res.on('end',()=>resolve({status:res.statusCode,raw,headers:res.headers,json:()=>JSON.parse(raw)}));
 });req.setTimeout(7000,()=>req.destroy(Error('Local fixture HTTPS timeout')));req.on('error',reject);req.end(data);
});
describe.skipIf(!uri)('actual local HTTPS buildServer with signed Stage1 proof and disposable Mongo replica',()=>{
 it('authenticates owner and non-owner independently, denies invalid/revoked/cross-host and never registers ambient APIs',async()=>{
  const old={mongodbName:config.mongodbName,mongodbUri:config.mongodbUri,jwtSecret:config.jwtSecret};
  const parsed=new URL(uri);if(parsed.hostname!=='127.0.0.1'||parsed.searchParams.get('directConnection')!=='true'||!parsed.searchParams.get('replicaSet'))throw Error('Dedicated loopback Mongo fixture only');
  const dbName='aimagic_stage_'+randomBytes(12).toString('hex');
  let db,server,verifyCount=0,calls=0;
  try{
   await closeDb();config.mongodbName=dbName;config.mongodbUri=uri;config.jwtSecret=randomBytes(48).toString('hex');
   const sdk={use:async()=>{calls++;throw Error('No real provider');},create:async()=>{calls++;throw Error('No real provider');},connectedAccounts:{list:async()=>{calls++;throw Error('No real provider');}},tools:{execute:async()=>{calls++;throw Error('No real provider');},getRawComposioToolBySlug:async()=>{calls++;throw Error('No real provider');}}};
   const fixture=localStageFixture({dbName,uri,replicaSet:parsed.searchParams.get('replicaSet'),jwtSecret:config.jwtSecret,sdk});
   const input={...fixture.input,provider:{...fixture.input.provider,proveBinding:async (scope,actualSdk)=>{expect(actualSdk).toBe(sdk);verifyCount++;return fixture.proof(scope);}}};
   db=await getDb();expect(db.databaseName).toBe(dbName);
   const make=async()=>{const result=buildServer({staging:input});await result.listen({port:0,host:'127.0.0.1'});return result;};
   const invoke=(path,opts)=>call(server,input.tls,fixture.descriptor.rpId,path,opts);
   // No pre-existing namespace marker: false capability, no provider even at startup.
   server=await make();expect((await invoke('/v1/composio/staging-capabilities')).status).toBe(503);expect(verifyCount).toBe(0);await server.close();server=null;
   await db.collection('aimagic_staging_identity').insertOne(fixture.marker,{writeConcern:{w:'majority'}});
   const owner={_id:new ObjectId(),email:'owner-fixture@stage.invalid',status:'active',role:'owner',plan:'free'};
   const member={_id:new ObjectId(),email:'member-fixture@stage.invalid',status:'active',role:'user',plan:'free'};
   await db.collection('users').insertMany([owner,member],{writeConcern:{w:'majority'}});
   const installations=[owner,member].map(u=>({installation_id:randomBytes(18).toString('base64url'),account_id:String(u._id),account_email:u.email,product:'flow',state:'active',revoked_at:null}));
   await db.collection('installations').insertMany(installations,{writeConcern:{w:'majority'}});
   const mint=(u,i,over={})=>jwt.sign({typ:'gateway_access_v2',email:u.email,account_id:String(u._id),installation_id:i.installation_id,product:'flow',...over},config.jwtSecret,{audience:'gateway',expiresIn:'5m'});
   const tokenA=mint(owner,installations[0]),tokenB=mint(member,installations[1]);
   server=await make();expect(verifyCount).toBe(1);
   for(const [u,i,native] of [[owner,installations[0],tokenA],[member,installations[1],tokenB]]){
    const r=await invoke('/v1/composio/staging-capabilities',{token:native});expect(r.status,r.raw).toBe(200);expect(r.headers['cache-control']).toBe('no-store');
    expect(r.json()).toEqual({version:1,stageId:fixture.descriptor.id,issuer:fixture.descriptor.issuer,accountId:String(u._id),installationId:i.installation_id,product:'flow',reviewOrigin:fixture.descriptor.reviewOrigin,rpId:fixture.descriptor.rpId,connectionAttempts:true,reviewedActions:true});
    const identity=await invoke('/auth/v2/identity',{token:native});expect(identity.status).toBe(200);expect(identity.json().user.accountId).toBe(String(u._id));
   }
   for(const token of [undefined,'invalid',mint(owner,installations[0],{account_id:undefined}),mint(owner,installations[0],{account_id:String(member._id)}),mint(owner,installations[0],{impersonated:true}),mint(owner,installations[0],{product:'coatcard'})])expect((await invoke('/v1/composio/staging-capabilities',{token})).status).toBe(403);
   expect((await invoke('/v1/composio/staging-capabilities?token=malformed',{token:tokenA})).status).toBe(403);
   expect((await invoke('/v1/composio/staging-capabilities',{token:tokenA,headers:{host:'other.invalid'}})).status).toBe(503);
   expect((await invoke('/v1/composio/staging-capabilities',{token:tokenA,headers:{'x-forwarded-proto':'https'}})).status).toBe(503);
   expect((await invoke('/v2/composio/review-auth',{token:tokenA})).status).not.toBe(200);
   expect((await invoke('/v1/composio/connect',{method:'POST',token:tokenB,body:{toolkit:'gmail'}})).status).toBe(409);
   expect((await invoke('/v1/ai/stream',{method:'POST',token:tokenB,body:{}})).status).toBe(404);
   expect((await invoke('/auth/v2/installations/session',{method:'POST',token:tokenA,body:{}})).status).toBe(404);
   await db.collection('installations').updateOne({installation_id:installations[0].installation_id},{$set:{state:'revoked',revoked_at:new Date()}},{writeConcern:{w:'majority'}});
   expect((await invoke('/v1/composio/staging-capabilities',{token:tokenA})).status).toBe(403);
   expect((await invoke('/v1/composio/staging-capabilities',{token:tokenB})).status).toBe(200);
   await db.collection('aimagic_staging_identity').updateOne({_id:fixture.marker._id},{$set:{maintenance:true}},{writeConcern:{w:'majority'}});
   expect((await invoke('/v1/composio/staging-capabilities',{token:tokenB})).status).toBe(503);
   expect(calls).toBe(0);
  }finally{
   await server?.close();
   // This test created this exact cryptographically unique synthetic namespace;
   // no pre-existing account data or unknown action is ever deleted.
   if(db?.databaseName===dbName&&/^aimagic_stage_[a-f0-9]{24}$/.test(dbName))await db.dropDatabase();
   await closeDb();Object.assign(config,old);
  }
 },30000);
});
