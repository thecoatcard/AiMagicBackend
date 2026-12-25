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
import {localStageFixture,fixtureTls,fakePasskey,fixtureBootstrap,fixtureRegistration,fixtureAssertion} from '../helpers/localStageFixture.js';
import {randomBytes,randomUUID} from 'node:crypto';

it('only signed exact local stage descriptor, key separation, strong JWT, TLS SAN and project proof enable the boundary',async()=>{
 const old={mongodbName:config.mongodbName,mongodbUri:config.mongodbUri,jwtSecret:config.jwtSecret};
 const env=process.env.NODE_ENV;
 try{
  config.mongodbName='aimagic_stage_guardtest';config.mongodbUri='mongodb://127.0.0.1:37151/?replicaSet=rs0&directConnection=true';config.jwtSecret=randomBytes(48).toString('hex');
  const fixture=localStageFixture({dbName:config.mongodbName,uri:config.mongodbUri,replicaSet:'rs0',jwtSecret:config.jwtSecret,sdk:{use:async()=>{},create:async()=>{},connectedAccounts:{list:async()=>{}},tools:{execute:async()=>{},getRawComposioToolBySlug:async()=>{}}}});
  const binding=verifyLocalStageBootstrap(fixture.input);expect(binding?.stage.id).toBe('guardtest');
  expect(exactStageRequest(binding,{raw:{socket:{remoteAddress:'127.0.0.1'}},protocol:'https',headers:{host:fixture.descriptor.rpId}})).toBe(true);
  for(const headers of [{host:'attacker.invalid'},{host:fixture.descriptor.rpId,'x-forwarded-proto':'https'},{host:fixture.descriptor.rpId,forwarded:''}])expect(exactStageRequest(binding,{raw:{socket:{remoteAddress:'127.0.0.1'}},protocol:'https',headers})).toBe(false);
  expect(exactStageRequest(binding,{raw:{socket:{remoteAddress:'127.0.0.1'}},protocol:'http',headers:{host:fixture.descriptor.rpId}})).toBe(false);
  expect(exactStageRequest(binding,{raw:{socket:{remoteAddress:'192.168.1.22'}},protocol:'https',headers:{host:fixture.descriptor.rpId}})).toBe(false);
  for(const invalid of [undefined,{enabled:true},{...fixture.input,signature:'invalid'},fixture.resign({rpId:'invalid'}),fixture.resign({reviewOrigin:'https://other.invalid'}),fixture.resign({databaseName:'keymanagement'}),fixture.resign({expiresAt:Date.now()-1}),fixture.resign({providerKeySha256:'e'.repeat(64)}),{...fixture.input,tls:fixtureTls('wrong.invalid')},{...fixture.input,attemptSecret:fixture.input.macKey},{...fixture.input,provider:{...fixture.input.provider,projectId:'wrong'}}])expect(verifyLocalStageBootstrap(invalid)).toBeNull();
  expect((await proveStageProvider(binding,{purpose:'project-binding',sdkContract:'composio-0.33'})).providerProjectId).toBe(fixture.descriptor.providerProjectId);
  const bad=verifyLocalStageBootstrap({...fixture.input,provider:{...fixture.input.provider,proveBinding:async scope=>fixture.proof({...scope,providerProjectId:'attacker'})}});
  await expect(proveStageProvider(bad,{purpose:'project-binding',sdkContract:'composio-0.33'})).rejects.toThrow('Local staging security');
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
 const data=body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body);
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
   const input={...fixture.input,provider:{...fixture.input.provider,proveBinding:async (scope,actualSdk)=>{expect(actualSdk).toBeUndefined();verifyCount++;return fixture.proof(scope);}}};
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

describe.skipIf(!uri)('actual combined Stage1 browser and native protocol over direct local TLS',()=>{
 it('OAuth verification gates reviewed actions, independent A/B enrollment, exact provider proof, one synthetic dispatch',async()=>{
  const old={mongodbName:config.mongodbName,mongodbUri:config.mongodbUri,jwtSecret:config.jwtSecret};
  const parsed=new URL(uri);if(parsed.hostname!=='127.0.0.1'||parsed.searchParams.get('directConnection')!=='true'||!parsed.searchParams.get('replicaSet'))throw Error('Dedicated loopback fixture only');
  const name='aimagic_stage_'+randomBytes(12).toString('hex');let server,db;
  const nativeBase='/v1/composio',browserBase='/v2/composio/review-auth',actionBase='/v2/composio/actions';
  const active=new Set(),sessions=new Map(),links=new Map(),dispatches=[],reads=[];
  const ca=owner=>'ca_'+owner.slice(-24),sessionId=owner=>'trs_'+owner.slice(-24),revision='2026-12-24T01:00:00.123456Z';
  const metadata={slug:'GMAIL_SEND_EMAIL',toolkit:{slug:'gmail'},version:'fixture-v1',tags:['writeHint'],inputParameters:{type:'object',properties:{recipient_email:{type:'string'},subject:{type:'string'},body:{type:'string'},is_html:{type:'boolean'}},required:['recipient_email','subject','body'],additionalProperties:false}};
  const readMetadata={slug:'GMAIL_FETCH_EMAILS',toolkit:{slug:'gmail'},version:'fixture-v1',tags:['readOnlyHint'],inputParameters:{type:'object',properties:{query:{type:'string'},max_results:{type:'integer'}}}};
  try{
   await closeDb();config.mongodbName=name;config.mongodbUri=uri;config.jwtSecret=randomBytes(48).toString('hex');db=await getDb();
   const sdk={create:async(owner,policy)=>{expect(policy.instant).toBe(false);const id=sessionId(owner);const session={sessionId:id,config:{user_id:owner,instant:false,multi_account:{enable:false}},toolkits:async()=>({items:[{slug:'gmail',isNoAuth:false,connection:active.has(owner)?{isActive:true,connectedAccount:{id:ca(owner),status:'ACTIVE'}}:{isActive:false}}],cursor:null,totalPages:1}),authorize:async(toolkit,options,req)=>{
     expect(toolkit).toBe('gmail');expect(req.maxRetries).toBe(0);const url=new URL(options.callbackUrl);expect(url.origin).toBe(stage.issuer);expect((await db.collection('composio_connection_attempts').findOne({_id:owner+':gmail'})).state).toBe('link_requested');links.set(owner,url.pathname);return {id:ca(owner),status:'INITIATED',redirectUrl:'https://connect.composio.dev/link/'+ca(owner)};
    }};sessions.set(id,session);return session;},use:async id=>sessions.get(id),connectedAccounts:{list:async({userIds,accountType})=>{const owner=userIds[0];expect(accountType).toBe('PRIVATE');return {items:active.has(owner)?[{id:ca(owner),toolkit:{slug:'gmail'},userId:owner,status:'ACTIVE',isDisabled:false,experimental:{accountType:'PRIVATE'},updatedAt:revision}]:[],nextCursor:null};}},tools:{getRawComposioToolBySlug:async tool=>tool==='GMAIL_FETCH_EMAILS'?readMetadata:metadata,execute:async(tool,opts,req)=>{expect(opts.version).toBe('fixture-v1');expect(req.maxRetries).toBe(0);expect(opts.allowTracing).toBe(false);if(tool==='GMAIL_FETCH_EMAILS'){reads.push({owner:opts.userId,account:opts.connectedAccountId});return {successful:true,data:{messages:[{id:'synthetic-message'}]}};}expect(tool).toBe('GMAIL_SEND_EMAIL');dispatches.push({owner:opts.userId,account:opts.connectedAccountId,subject:opts.arguments.subject});return opts.arguments.subject==='Unknown synthetic action'?{successful:true,data:{unconfirmed:true}}:{successful:true,data:{id:'synthetic-message'}};}}};
   const fixture=localStageFixture({dbName:name,uri,replicaSet:parsed.searchParams.get('replicaSet'),jwtSecret:config.jwtSecret,sdk}),stage=fixture.descriptor;
   await db.collection('aimagic_staging_identity').insertOne(fixture.marker,{writeConcern:{w:'majority'}});
   async function user(role){const id=new ObjectId(),account=fakePasskey(String(id)),email=role+'@fixture.invalid',installationId=randomUUID();await db.collection('users').insertOne({_id:id,email,status:'active',role,plan:'free'},{writeConcern:{w:'majority'}});await db.collection('installations').insertOne({installation_id:installationId,account_id:String(id),account_email:email,product:'flow',state:'active',revoked_at:null},{writeConcern:{w:'majority'}});return {...account,owner:'aimagic_'+id,token:jwt.sign({typ:'gateway_access_v2',email,account_id:String(id),installation_id:installationId,product:'flow'},config.jwtSecret,{audience:'gateway',expiresIn:'5m'})};}
   const A=await user('owner'),B=await user('user');
   server=buildServer({staging:fixture.input});await server.listen({host:'127.0.0.1',port:0});
   const invoke=(path,opts)=>call(server,fixture.input.tls,stage.rpId,path,opts),native=(account,path,method='GET',body)=>invoke(path,{method,body,token:account.token});
   expect((await native(A,nativeBase+'/staging-capabilities')).status).toBe(200);
   const browser=(path,{method='GET',body,session,csrf=session?.csrf,...more}={})=>invoke(path,{method,body,headers:{origin:stage.issuer,'sec-fetch-site':'same-origin',...(session&&{cookie:session.cookie}),...(csrf&&{'x-review-csrf':csrf}),...more}});
   const cookie=(r,name)=>{const entry=[r.headers['set-cookie']].flat().find(value=>value?.startsWith(name+'='));expect(entry).toContain('Secure; HttpOnly; SameSite=Strict');return entry.split(';')[0];};
   async function enroll(account){const begin=await browser(browserBase+'/begin',{method:'POST',body:{purpose:'enroll'}});expect(begin.status,begin.raw).toBe(200);const flow={cookie:cookie(begin,'__Host-aimagic-review-flow'),csrf:begin.json().csrf};const bootstrap=await browser(browserBase+'/bootstrap',{method:'POST',session:flow,body:{proof:fixtureBootstrap(stage,fixture.authorityKeys,account,begin.json().challenge,'enroll')}});expect(bootstrap.status,bootstrap.raw).toBe(200);account.userHandle=bootstrap.json().user.id;const register=await browser(browserBase+'/register',{method:'POST',session:flow,body:{credential:fixtureRegistration(stage,account,bootstrap.json().challenge)}});expect(register.status,register.raw).toBe(200);const confirm=await browser(browserBase+'/confirm-enrollment',{method:'POST',session:flow,body:{assertion:fixtureAssertion(stage,account,register.json().challenge)}});expect(confirm.status,confirm.raw).toBe(200);return {cookie:cookie(confirm,'__Host-aimagic-review'),csrf:confirm.json().csrf};}
   const aSession=await enroll(A),bSession=await enroll(B);
   const link=account=>native(account,nativeBase+'/connect-attempt','POST',{toolkit:'gmail',clientRequestId:randomUUID()});
   const aLink=await link(A),bLink=await link(B);expect(aLink.status,aLink.raw).toBe(200);expect(bLink.status,bLink.raw).toBe(200);expect(aLink.json().state).toBe('callback_ready');expect(bLink.json().state).toBe('callback_ready');expect(links.size).toBe(2);
   active.add(A.owner);active.add(B.owner);
   const status=account=>native(account,nativeBase+'/toolkit-status?toolkit=gmail&readProof=1');
   const read=account=>native(account,nativeBase+'/execute','POST',{tool:'GMAIL_FETCH_EMAILS',arguments:{query:'subject:fixture',max_results:1}});
   const propose=(account,subject)=>native(account,actionBase+'/prepare','POST',{clientActionId:randomUUID(),tool:'GMAIL_SEND_EMAIL',arguments:{recipient_email:'recipient@fixture.invalid',subject,body:'Synthetic fixture only'}});
   expect((await status(A)).json().connectionState).toBe('unknown');expect((await propose(A,'Before callback')).status).not.toBe(200);expect((await read(A)).status).toBe(409);expect((await read(B)).status).toBe(409);expect(dispatches).toHaveLength(0);expect(reads).toHaveLength(0);
   const callback=links.get(A.owner);expect(callback).toBeTruthy();
   const landing=await invoke(callback+'?code=fixture-provider-code&state=fixture-provider-state',{headers:{'sec-fetch-site':'cross-site'}});expect(landing.status).toBe(200);expect(landing.raw).not.toContain('fixture-provider-code');
   expect((await browser(callback+'/confirm',{session:bSession})).status).toBe(403);
   const form=(session,path)=>browser(path+'/confirm',{method:'POST',session,body:'csrf='+encodeURIComponent(session.csrf),'content-type':'application/x-www-form-urlencoded'});
   expect((await form(aSession,callback)).status).toBe(200);
   expect((await status(A)).json().connectionState).toBe('connected');expect((await status(B)).json().connectionState).toBe('unknown');expect((await read(A)).status).toBe(200);expect((await read(B)).status).toBe(409);expect(reads).toEqual([{owner:A.owner,account:ca(A.owner)}]);
   const proposed=await propose(A,'One synthetic reviewed action');expect(proposed.status,proposed.raw).toBe(200);const id=proposed.json().actionId;
   expect((await browser(actionBase+'/review/'+id,{session:bSession})).status).not.toBe(200);
   const exactReview=await browser(actionBase+'/review/'+id,{session:aSession});expect(exactReview.status,exactReview.raw).toBe(200);expect(exactReview.raw).toContain('recipient@fixture.invalid');const challenge=exactReview.raw.match(/data-challenge="([A-Za-z0-9_-]+)"/)[1];
   const approve=assertion=>browser(actionBase+'/review/'+id+'/approve',{method:'POST',session:aSession,body:{assertion}});expect((await approve(fixtureAssertion(stage,A,challenge,1))).status).not.toBe(200);expect((await approve(fixtureAssertion(stage,A,challenge))).json().state).toBe('APPROVED');
   const execution=await Promise.all([native(A,actionBase+'/'+id+'/execute','POST'),native(A,actionBase+'/'+id+'/execute','POST')]);expect(execution.filter(r=>r.status===200)).toHaveLength(1);expect(dispatches).toEqual([{owner:A.owner,account:ca(A.owner),subject:'One synthetic reviewed action'}]);
   expect((await native(B,actionBase+'/'+id+'/execute','POST')).status).not.toBe(200);
   expect((await form(bSession,links.get(B.owner))).status).toBe(200);expect((await status(B)).json().connectionState).toBe('connected');expect((await read(B)).status).toBe(200);expect(reads).toEqual([{owner:A.owner,account:ca(A.owner)},{owner:B.owner,account:ca(B.owner)}]);expect(dispatches).toHaveLength(1);
   const approveFor=async(account,session,subject)=>{const proposal=await propose(account,subject);expect(proposal.status,proposal.raw).toBe(200);const actionId=proposal.json().actionId,page=await browser(actionBase+'/review/'+actionId,{session});expect(page.status).toBe(200);const challenge=page.raw.match(/data-challenge="([A-Za-z0-9_-]+)"/)[1];expect((await browser(actionBase+'/review/'+actionId+'/approve',{method:'POST',session,body:{assertion:fixtureAssertion(stage,account,challenge)}})).json().state).toBe('APPROVED');return actionId;};
   const unknown=await approveFor(B,bSession,'Unknown synthetic action');expect((await native(B,actionBase+'/'+unknown+'/execute','POST')).json().state).toBe('UNCERTAIN');expect((await native(B,actionBase+'/'+unknown+'/execute','POST')).status).not.toBe(200);expect(dispatches).toHaveLength(2);expect(dispatches[1]).toEqual({owner:B.owner,account:ca(B.owner),subject:'Unknown synthetic action'});
   const revoked=await approveFor(A,aSession,'Approved then logged out');expect((await browser(browserBase+'/logout',{method:'POST',session:aSession,body:{}})).status).toBe(200);expect((await native(A,actionBase+'/'+revoked+'/execute','POST')).status).not.toBe(200);expect(dispatches).toHaveLength(2);
  }finally{await server?.close();if(db?.databaseName===name&&/^aimagic_stage_[a-f0-9]{24}$/.test(name))await db.dropDatabase();await closeDb();Object.assign(config,old);}
 },45000);
});

it('stage deadline blocks every direct and nested provider operation and rejects a late result',async()=>{
 const {guardStageSdk}=await import('../../src/services/localStagingTrust.js');
 const old={mongodbName:config.mongodbName,mongodbUri:config.mongodbUri,jwtSecret:config.jwtSecret};
 const {vi}=await import('vitest');let now=Date.now(),calls=[],release;
 const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
 try{
  config.mongodbName='aimagic_stage_deadline';config.mongodbUri='mongodb://127.0.0.1:37151/?replicaSet=qa14&directConnection=true';config.jwtSecret=randomBytes(48).toString('hex');
  const method=name=>async()=>{calls.push(name);return {ok:true};};
  const session={sessionId:'fixture-private',config:{user_id:'fixture',instant:false},toolkits:method('toolkits'),authorize:method('authorize'),search:method('search'),update:method('update'),execute:method('session-execute'),proxyExecute:method('proxy')};
  const sdk={use:async()=>{calls.push('use');return session;},create:async()=>{calls.push('create');return session;},connectedAccounts:{list:method('list')},tools:{getRawComposioToolBySlug:method('schema'),execute:async()=>{calls.push('execute');await new Promise(r=>release=r);return {successful:true};}}};
  const f=localStageFixture({dbName:config.mongodbName,uri:config.mongodbUri,replicaSet:'qa14',jwtSecret:config.jwtSecret,sdk});
  const binding=verifyLocalStageBootstrap(f.input),guarded=guardStageSdk(binding),opts={maxRetries:0};
  const nested=await guarded.use('fixture',undefined,opts);expect(nested.sessionId).toBe(session.sessionId);expect(nested.config).toEqual(session.config);expect(nested).not.toBe(session);
  await expect(guarded.tools.execute('fixture',{}, {maxRetries:1})).rejects.toThrow('Local staging security');
  const pending=guarded.tools.execute('fixture',{},opts);expect(calls).toEqual(['use','execute']);now=f.descriptor.expiresAt+1;
  for(const operation of [()=>guarded.use('fixture',undefined,opts),()=>guarded.create('fixture',{},opts),()=>guarded.connectedAccounts.list({},opts),()=>guarded.tools.getRawComposioToolBySlug('fixture',undefined,opts),()=>guarded.tools.execute('fixture',{},opts),...['toolkits','authorize','search','update','execute','proxyExecute'].map(name=>()=>nested[name]({},opts))])await expect(operation()).rejects.toThrow('Local staging security');
  release();await expect(pending).rejects.toThrow('Local staging security');expect(calls).toEqual(['use','execute']);
 }finally{clock.mockRestore();Object.assign(config,old);}
});

it('provider proof adapter sees only immutable bound metadata and cannot issue send or authorize',async()=>{
 const old={mongodbName:config.mongodbName,mongodbUri:config.mongodbUri,jwtSecret:config.jwtSecret};
 let calls=0;
 try{
  config.mongodbName='aimagic_stage_proofscope';config.mongodbUri='mongodb://127.0.0.1:37151/?replicaSet=qa14&directConnection=true';config.jwtSecret=randomBytes(48).toString('hex');
  const fake=async()=>{calls++;return {successful:true};};
  const sdk={use:async()=>({sessionId:'fixture',config:{},authorize:fake,update:fake,proxyExecute:fake}),create:fake,connectedAccounts:{list:fake},tools:{execute:fake,getRawComposioToolBySlug:fake}};
  const f=localStageFixture({dbName:config.mongodbName,uri:config.mongodbUri,replicaSet:'qa14',jwtSecret:config.jwtSecret,sdk});
  const seen=[];const input={...f.input,provider:{...f.input.provider,proveBinding:async function(meta,transport){
   seen.push(meta);const borrowed=transport??this?.sdk;if(borrowed?.tools?.execute)await borrowed.tools.execute('GMAIL_SEND_EMAIL',{}, {maxRetries:0});
   return f.proof(meta);
  },proveMailbox:async function(meta,transport){
   seen.push(meta);const borrowed=transport??this?.sdk;if(borrowed?.use){const session=await borrowed.use('fixture',undefined,{maxRetries:0});await session.authorize('gmail',{}, {maxRetries:0});}
   return f.proof(meta,{email:'fixture@example.invalid'});
  }}};
  const binding=verifyLocalStageBootstrap(input);expect(binding).not.toBeNull();
  expect((await proveStageProvider(binding,{purpose:'project-binding',sdkContract:'composio-0.33'})).providerProjectId).toBe(f.descriptor.providerProjectId);
  const scope={purpose:'mailbox',owner:'aimagic_'+ 'a'.repeat(24),sessionId:'fixture',toolkit:'gmail',accountId:'fixture-private',connectionRevision:'fixture-revision',sessionPolicyFingerprint:'a'.repeat(64)};
  expect((await proveStageProvider(binding,scope)).email).toBe('fixture@example.invalid');
  expect(seen).toHaveLength(2);expect(seen.every(Object.isFrozen)).toBe(true);expect(calls).toBe(0);
 }finally{Object.assign(config,old);}
});
