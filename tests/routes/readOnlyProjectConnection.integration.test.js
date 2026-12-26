
import Fastify from 'fastify';
import { afterAll,beforeAll,describe,expect,it,vi } from 'vitest';
import { MongoClient,ObjectId } from 'mongodb';
import Redis from 'ioredis';
import { randomBytes,randomUUID } from 'node:crypto';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { Writable } from 'node:stream';

const shared=vi.hoisted(()=>({db:null,redis:null,sdk:null}));
vi.mock('../../src/db/client.js',async original=>({...await original(),getDb:async()=>shared.db}));
vi.mock('../../src/redis/client.js',async original=>({...await original(),getRedis:()=>shared.redis}));
vi.mock('../../src/routes/composio.js',async original=>({...await original(),composio:()=>shared.sdk}));
import { persistOtp,verifyOtp } from '../../src/auth/otp.js';
import { composioRoutes } from '../../src/routes/composio.js';
import { createReadOnlyProjectConnection,readReadOnlyConnectionConfig,readOnlyConnectionProofAllowed,verifyReadOnlyConnectIngress,verifyRenderReadOnlyIngressProbe,
  READONLY_CONNECT_BASE as BASE, CONNECT_CALLBACK_COOKIE } from '../../src/services/readOnlyProjectConnection.js';
import { createReadOnlyConnectionBrowserAuth,browserAuthRoutes } from '../../src/services/readOnlyConnectionBrowserAuth.js';
import { readOnlyProjectConnectionBrowserRoutes } from '../../src/routes/readOnlyProjectConnectionRoutes.js';

const origin='https://aimagicbackend.onrender.com',host=new URL(origin).host;
const mongoURI=process.env.GATEWAY_TEST_ACTION_MONGO_URL,redisURI=process.env.READ_ONLY_BROWSER_TEST_REDIS_URL;
const random=()=>randomBytes(32).toString('base64url');
const projectId='pr_4l40cjUfzENv';
const configEnv=()=>({ COMPOSIO_READONLY_CONNECT_ENABLED:'true',COMPOSIO_READONLY_CONNECT_LINKS_ENABLED:'true',COMPOSIO_READONLY_CONNECT_PROJECT_ID:projectId,
  COMPOSIO_READONLY_CONNECT_ORIGIN:origin,COMPOSIO_READONLY_CONNECT_LOG_POLICY_VERIFIED:'true',
  COMPOSIO_READONLY_CONNECT_INGRESS:'direct-tls',COMPOSIO_READONLY_CONNECT_TOOLKITS:'gmail,github',
  COMPOSIO_READONLY_CONNECT_SECRET:random() });
const account=()=>{const accountId=new ObjectId().toString(),installationId=randomUUID();
 return {principal:{owner:'aimagic_'+accountId,accountId,installationId,sessionEpoch:installationId,product:'flow'},
   email:accountId+'@synthetic.invalid',bearer:random()};};

describe('read-only connection bootstrap and ingress denial',()=>{
 it('does not enable from an incomplete flag or concurrent experimental independent-review feature',()=>{
  expect(readReadOnlyConnectionConfig({COMPOSIO_READONLY_CONNECT_ENABLED:'true'})).toBeNull();
  expect(readReadOnlyConnectionConfig({...configEnv(),EXTERNAL_REVIEW_SETUP_ENABLED:'true'})).toBeNull();
  expect(readReadOnlyConnectionConfig({...configEnv(),COMPOSIO_READONLY_CONNECT_TOOLKITS:'docnify'})).toBeNull();
  expect(readReadOnlyConnectionConfig({...configEnv(),COMPOSIO_READONLY_CONNECT_SECRET:'unsafe'})).toBeNull();
  expect(readReadOnlyConnectionConfig(configEnv()).linksEnabled).toBe(true);
  expect(readReadOnlyConnectionConfig({...configEnv(),COMPOSIO_READONLY_CONNECT_LINKS_ENABLED:'false'}).linksEnabled).toBe(false);
  for(const toolkit of ['googledocs','outlook'])expect(readReadOnlyConnectionConfig({...configEnv(),COMPOSIO_READONLY_CONNECT_TOOLKITS:toolkit})).toBeNull();
 });
 it('rejects client header-only HTTPS claims and non-loopback proxy sockets',()=>{
  const direct=readReadOnlyConnectionConfig(configEnv());
  const proxy=readReadOnlyConnectionConfig({...configEnv(),COMPOSIO_READONLY_CONNECT_INGRESS:'render-local-proxy',RENDER:'true'});
  const request={headers:{host,'x-forwarded-proto':'https'},raw:{socket:{remoteAddress:'192.0.2.1'}},protocol:'http'};
  expect(verifyReadOnlyConnectIngress(request,direct)).toBe(false);
  expect(verifyReadOnlyConnectIngress(request,proxy)).toBe(false);
  expect(verifyReadOnlyConnectIngress({...request,headers:{...request.headers,'x-forwarded-proto':'https,http'},raw:{socket:{remoteAddress:'127.0.0.1'}}},proxy)).toBe(false);
  expect(verifyReadOnlyConnectIngress({...request,headers:{...request.headers,forwarded:'proto=https'},raw:{socket:{remoteAddress:'127.0.0.1'}}},proxy)).toBe(false);
 });
});

describe('no-secret Render ingress probe',()=>{
 it('uses the same strict ingress boundary and never succeeds when links are enabled',()=>{
  const env={RENDER:'true',COMPOSIO_READONLY_CONNECT_INGRESS_PROBE_ENABLED:'true'};
  const req={headers:{host,'x-forwarded-proto':'https'},raw:{socket:{remoteAddress:'127.0.0.1'}}};
  expect(verifyRenderReadOnlyIngressProbe(req,env)).toBe(true);
  expect(verifyRenderReadOnlyIngressProbe(req,{...env,RENDER:'false'})).toBe(false);
  expect(verifyRenderReadOnlyIngressProbe(req,{...env,COMPOSIO_READONLY_CONNECT_LINKS_ENABLED:'true'})).toBe(false);
  expect(verifyRenderReadOnlyIngressProbe({...req,raw:{socket:{remoteAddress:'203.0.113.10'}}},env)).toBe(false);
  expect(verifyRenderReadOnlyIngressProbe({...req,headers:{...req.headers,forwarded:'proto=https'}},env)).toBe(false);
 });
 it('ordinary server can prove ingress-only state without SDK, DB, callback or secrets',async()=>{
  vi.stubEnv('COMPOSIO_READONLY_CONNECT_INGRESS_PROBE_ENABLED','true');
  vi.stubEnv('COMPOSIO_READONLY_CONNECT_ENABLED','false');
  vi.stubEnv('COMPOSIO_READONLY_CONNECT_LINKS_ENABLED','false');vi.stubEnv('RENDER','true');
  const {buildServer}=await import('../../src/server.js');const app=buildServer();
  try{
   await app.ready();
   const path=BASE+'/ingress-probe',headers={host,'x-forwarded-proto':'https'};
   const good=await app.inject({url:path,headers});expect(good.statusCode).toBe(204);
   expect(good.headers['x-aimagic-read-only-connection']).toBe('ingress-only');
   expect((await app.inject({url:path,headers,remoteAddress:'203.0.113.10'})).statusCode).toBe(403);
   expect((await app.inject({url:path,headers:{...headers,authorization:'Bearer synthetic'}})).statusCode).toBe(403);
   expect((await app.inject({url:path+'?marker=synthetic-not-secret',headers})).statusCode).toBe(403);
   expect((await app.inject({url:BASE+'/callback',headers})).statusCode).toBe(503);
  }finally{await app.close();vi.unstubAllEnvs();}
 },15000);
});

describe.skipIf(!mongoURI||!redisURI)('ordinary read-only connection: actual local TLS, Mongo, Redis OTP and private provider fixture',()=>{
 let mongo,db,dbName,tmp,cert;
 const otpKeys=new Set();
 beforeAll(async()=>{
  expect(mongoURI).toBe('mongodb://127.0.0.1:37151/?replicaSet=qa14&directConnection=true');
  expect(redisURI).toBe('redis://127.0.0.1:37148/14');
  mongo=new MongoClient(mongoURI,{serverSelectionTimeoutMS:5000});
  await mongo.connect();expect(await mongo.db('admin').command({hello:1})).toMatchObject({setName:'qa14',isWritablePrimary:true,hosts:['127.0.0.1:37151']});
  dbName='aimagic_ro_connect_fixture_'+randomBytes(14).toString('hex');db=mongo.db(dbName);shared.db=db;
  await db.collection('fixture_marker').insertOne({_id:dbName,purpose:'synthetic-readonly-lifecycle'});
  shared.redis=new Redis(redisURI,{maxRetriesPerRequest:1,retryStrategy:()=>null});expect(await shared.redis.ping()).toBe('PONG');
  tmp=mkdtempSync(join(tmpdir(),'flow-readonly-project-'));
  execFileSync(process.env.AIMAGIC_TEST_OPENSSL??'openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(tmp,'key.pem'),'-out',join(tmp,'cert.pem'),'-days','1','-subj','/CN='+host,'-addext','subjectAltName=DNS:'+host],{stdio:'ignore'});
  cert={key:readFileSync(join(tmp,'key.pem')),cert:readFileSync(join(tmp,'cert.pem'))};
 },20000);
 afterAll(async()=>{
  if(db&&/^aimagic_ro_connect_fixture_[a-f0-9]{28}$/.test(dbName)&&await db.collection('fixture_marker').findOne({_id:dbName,purpose:'synthetic-readonly-lifecycle'}))await db.dropDatabase();
  await mongo?.close();
  for(const key of otpKeys)await shared.redis.del(key);
  await shared.redis?.quit();shared.redis=null;shared.db=null;
  if(tmp&&tmp.startsWith(join(tmpdir(),'flow-readonly-project-')))rmSync(tmp,{recursive:true,force:true});
 });
 it('mounts the ordinary buildServer callback/browser routes rather than the disabled fallback',async()=>{
   shared.sdk={use:async()=>null,authConfigs:{list:async()=>({items:[]})},connectedAccounts:{list:async()=>({items:[]}),completeAuth:async()=>null}};
   const vars={...configEnv(),COMPOSIO_READONLY_CONNECT_LINKS_ENABLED:'false',COMPOSIO_READONLY_CONNECT_INGRESS_PROBE_ENABLED:'true',COMPOSIO_READONLY_CONNECT_INGRESS:'render-local-proxy',RENDER:'true'};
   for(const [key,value] of Object.entries(vars))vi.stubEnv(key,value);
   const {buildServer}=await import('../../src/server.js');
   const app=buildServer();
   try{
    await app.ready();
    const headers={host,'x-forwarded-proto':'https'};
    const probe=await app.inject({url:BASE+'/ingress-probe',headers});
    expect(probe.statusCode).toBe(204);expect(probe.headers['x-aimagic-read-only-connection']).toBe('mounted');
    const invalidCallback=await app.inject({url:BASE+'/callback',headers});
    expect(invalidCallback.statusCode).toBe(403);
    const browser=await app.inject({url:BASE+'/browser-auth/'+random(),headers});
    expect(browser.statusCode).toBe(403);
    const noAuth=await app.inject({url:BASE+'/capabilities',headers});
    expect(noAuth.statusCode).toBe(401);
    expect(app.hasRoute({method:'GET',url:BASE+'/capabilities'})).toBe(true);
    expect(app.hasRoute({method:'POST',url:BASE+'/start'})).toBe(true);
   }finally{await app.close();vi.unstubAllEnvs();shared.sdk=null;}
 },15000);
 async function fixture({badReceipt=false,linksEnabled=true,calendarMode='off'}={}){
  const config=readReadOnlyConnectionConfig({...configEnv(),COMPOSIO_READONLY_CONNECT_LINKS_ENABLED:String(linksEnabled),
   ...(calendarMode!=='off'&&{COMPOSIO_READONLY_CONNECT_TOOLKITS:'gmail,github,googlecalendar'})}),a=account(),b=account(),users=[a,b];
  const active=new Map(users.map(u=>[u.principal.accountId,u.principal])),states=new Map();
  for(const u of users){
   const p=u.principal;await db.collection('users').insertOne({_id:new ObjectId(p.accountId),email:u.email,status:'active'});
   await db.collection('composio_sessions').insertOne({_id:p.owner,sessionId:'sess_'+p.accountId});
  }
  let timeOffset=0;const hideRouter=new Set();const count={links:0,redeems:0,email:0,emptyChecks:0},recent='2026-12-26T07:00:00.123456Z';
  const currentPrincipal=async p=>active.get(p.accountId)??null;
  const row=(owner,toolkit,s)=>({id:s.id,toolkit:{slug:toolkit},authConfig:{id:config.pins[toolkit],isDisabled:false},
    userId:owner,status:s.status,isDisabled:false,experimental:{accountType:'PRIVATE',aclConfigForShared:{allowAllUsers:false,allowedUserIds:[],notAllowedUserIds:[]}},updatedAt:recent});
  const getState=(owner,toolkit)=>states.get(owner+':'+toolkit);
  const externalPending=(u,toolkit)=>{
   const owner=u.principal.owner,s={id:'ca_'+randomBytes(8).toString('hex'),toolkit,owner,status:'INITIATED',uri:'opaque-'+random()};
   states.set(owner+':'+toolkit,s);return s;
  };
  let calendarEvidence=calendarMode;
  const calendarSchema={type:'object',properties:{calendar_id:{type:'string'},max_results:{type:'integer'}},additionalProperties:false};
  const sdk={
   tools:{
    getRawComposioToolBySlug:async(slug,_,opts)=>{
     expect(opts.maxRetries).toBe(0);
     const invalid=slug==='GOOGLECALENDAR_EVENTS_LIST';
     return {slug,toolkit:{slug:'googlecalendar'},version:invalid&&calendarEvidence==='latest'?'latest':'20261221_00',
      tags:invalid&&calendarEvidence==='mutation'?['readOnlyHint','updateHint']:['readOnlyHint'],
      inputParameters:invalid&&calendarEvidence==='schema'?{type:'object',unsupported:true}:calendarSchema};
    },
    execute:vi.fn(async()=>({successful:true,data:{items:[]}})),
   },
   use:async id=>{
    const u=users.find(u=>'sess_'+u.principal.accountId===id);expect(u).toBeTruthy();const owner=u.principal.owner;
    return {sessionId:id,configVersion:1,config:{user_id:owner,instant:false,auth_configs:{}},
      toolkits:async query=>({items:(query.toolkits??['gmail','github']).map(slug=>{
       const s=hideRouter.has(owner+':'+slug)?undefined:getState(owner,slug);return {slug,name:slug,isNoAuth:false,connection:{isActive:s?.status==='ACTIVE',
        ...(s&&{connectedAccount:{id:s.id,status:s.status}})}};
      }),totalPages:1}),
      authorize:async(toolkit,options,opts)=>{expect(options).toEqual({experimental:{accountType:'PRIVATE'}});expect(opts.maxRetries).toBe(0);
       const s={id:'ca_'+randomBytes(8).toString('hex'),toolkit,owner,status:'INITIATED',uri:'opaque-'+random()};
       expect(states.has(owner+':'+toolkit)).toBe(false);states.set(owner+':'+toolkit,s);count.links++;
       return {id:s.id,status:'INITIATED',redirectUrl:'https://connect.composio.dev/link/'+random()};
      }};
   },
   authConfigs:{list:async(query,opts)=>{expect(opts.maxRetries).toBe(0);return {items:[{id:query.toolkit==='googlecalendar'&&calendarEvidence==='auth'?'wrong-config':config.pins[query.toolkit],
      toolkit:{slug:query.toolkit},status:'ENABLED',isComposioManaged:true,authScheme:'OAUTH2'}],nextCursor:null,totalPages:1};}},
   connectedAccounts:{
    list:async(query,opts)=>{expect(query.accountType).toBe('PRIVATE');expect(opts.maxRetries).toBe(0);
     const items=[...states.values()].filter(s=>query.userIds.includes(s.owner)&&query.toolkitSlugs.includes(s.toolkit)&&
       (!query.authConfigIds||query.authConfigIds.includes(config.pins[s.toolkit]))&&(!query.statuses||query.statuses.includes(s.status)))
       .map(s=>row(s.owner,s.toolkit,s));
     if(query.statuses?.includes('ACTIVE')&&query.statuses?.includes('INITIATED')&&query.statuses?.includes('INITIALIZING')&&!items.length)count.emptyChecks++;
     return {items,nextCursor:null,totalPages:1};
    },
    completeAuth:async({userId,sessionUri},opts)=>{
      expect(opts.maxRetries).toBe(0);const s=[...states.values()].find(s=>s.uri===sessionUri);
      expect(s).toBeTruthy();expect(s.owner).toBe(userId);expect(s.status).toBe('INITIATED');
      count.redeems++;s.status='ACTIVE';return {connectedAccountId:badReceipt?'foreign-account':s.id,toolkitSlug:s.toolkit};
    },
   }
  };
  let browserAuth;
  const connection=await createReadOnlyProjectConnection({config,db,sdk,currentPrincipal,authorizeBrowser:(...args)=>browserAuth?.authorizeBrowser(...args),now:()=>Date.now()+timeOffset});
  expect(connection).toBeTruthy();
  browserAuth=await createReadOnlyConnectionBrowserAuth({db,reviewOrigin:origin,lookupSetup:connection.lookupSetup,currentPrincipal,
   verifyIngress:req=>verifyReadOnlyConnectIngress(req,config),lookupAccount:async value=>users.map(u=>({_id:u.principal.accountId,email:u.email,status:'active'})).find(u=>u.email===value)??null,
   generateOtp:()=> '123456',storeOtp:async(email,otp,scope,opts)=>{otpKeys.add('otp:'+scope+':'+email);otpKeys.add('otp_attempts:'+scope+':'+email);return persistOtp(email,otp,scope,opts);},
   consumeOtp:verifyOtp,deliverEmail:async()=>{count.email++;}});
  expect(browserAuth).toBeTruthy();
  let logs='';const stream=new Writable({write(chunk,_enc,done){logs+=String(chunk);done();}});
  const app=Fastify({https:cert,disableRequestLogging:true,logger:{stream,level:'info'}});
  await app.register(browserAuthRoutes,{browserAuth,reviewOrigin:origin});
  await app.register(readOnlyProjectConnectionBrowserRoutes,{connection});
  await app.register(async native=>{
   function identity(token){const u=users.find(x=>x.bearer===token);return u&&{valid:true,verifiedAccountId:u.principal.accountId,accountId:u.principal.accountId,installationId:u.principal.installationId,product:'flow',email:u.email,role:'user',plan:'free'};}
   native.addHook('preHandler',async req=>{const u=identity(req.headers.authorization?.slice(7));if(u)req.user={...u,sessionVersion:'v2'};});
   native.register(composioRoutes,{client:sdk,readOnlyConnectionCapability:connection,readOnlyFence:p=>readOnlyConnectionProofAllowed(db,p),validateConnectionIdentity:async t=>identity(t)});
  });
  await app.listen({host:'127.0.0.1',port:0});const port=app.server.address().port;
  function request(method,path,{user,cookies=[],data,headers={}}={}){
   const payload=data===undefined?null:user?JSON.stringify(data):new URLSearchParams(data).toString();
   return new Promise((resolve,reject)=>{const req=https.request({hostname:'127.0.0.1',port,servername:host,ca:cert.cert,path,method,headers:{host,
    ...(user&&{authorization:'Bearer '+user.bearer}),...(cookies.length&&{cookie:cookies.join('; ')}),
    ...(payload!==null&&{'content-type':user?'application/json':'application/x-www-form-urlencoded','content-length':Buffer.byteLength(payload)}),
    ...(method==='POST'&&!user&&{origin,'sec-fetch-site':'same-origin'}),...headers}},res=>{
     let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body,json:()=>JSON.parse(body)}));
    });req.on('error',reject);if(payload!==null)req.write(payload);req.end();});
  }
  const cookie=(r,name)=>r.headers['set-cookie']?.find(v=>v.startsWith(name+'='))?.split(';')[0];
  const csrf=r=>r.body.match(/name="csrf" value="([A-Za-z0-9_-]{43})"/)?.[1];
  const form=r=>({csrf:csrf(r),nonce:r.body.match(/name="nonce" value="([A-Za-z0-9_-]{43})"/)?.[1]});
  const nativeStart=(u,toolkit='gmail')=>request('POST',BASE+'/start',{user:u,data:{toolkit,clientRequestId:randomUUID()}});
  const start=async(u,toolkit='gmail',other,beforeLink)=>{
   const r=await nativeStart(u,toolkit);expect(r.status).toBe(200);const receipt=r.json();expect(receipt.state).toBe('prepared');
   const setup=new URL(receipt.setupUrl).pathname;
   const redirect=await request('GET',setup);expect(redirect.status).toBe(303);
   const auth=redirect.headers.location;
   const page=await request('GET',auth),initCookie=cookie(page,'__Host-aimagic-readonly-connection');expect(page.status).toBe(200);expect(initCookie).toBeTruthy();
   if(other){const wrong=await request('POST',auth,{cookies:[initCookie],data:{action:'issue',email:other.email,otp:'',csrf:csrf(page)}});expect(wrong.status).toBe(403);}
   const issued=await request('POST',auth,{cookies:[initCookie],data:{action:'issue',email:u.email,otp:'',csrf:csrf(page)}});expect(issued.status).toBe(200);
   const approved=await request('POST',auth,{cookies:[initCookie],data:{action:'verify',email:u.email,otp:'123456',csrf:csrf(issued)}});
   expect(approved.status).toBe(303);const authCookie=cookie(approved,'__Host-aimagic-readonly-connection');expect(authCookie).toBeTruthy();
   const setupForm=await request('GET',setup,{cookies:[authCookie]});expect(setupForm.status).toBe(200);
   if(beforeLink)beforeLink();
   const linked=await request('POST',setup,{cookies:[authCookie],data:form(setupForm)});
   if(beforeLink&&linked.status!==303)return linked;
   expect(linked.status).toBe(303);
   expect(linked.headers.location).toMatch(/^https:\/\/connect\.composio\.dev\/link\//);
   const lax=cookie(linked,CONNECT_CALLBACK_COOKIE);expect(lax).toBeTruthy();expect(linked.headers['set-cookie'][0]).toContain('SameSite=Lax');
   return {receipt,setup,authCookie,lax,state:getState(u.principal.owner,toolkit)};
  };
  const callback=async link=>{
   const path=BASE+'/callback?session_uri='+encodeURIComponent(link.state.uri);
   const stolen=await request('GET',path);expect(stolen.status).toBe(403);
   const staged=await request('GET',path,{cookies:[link.lax],headers:{'sec-fetch-site':'cross-site'}});expect(staged.status).toBe(303);
   expect(staged.headers.location).not.toContain(link.state.uri);
   const landing=await request('GET',staged.headers.location,{cookies:[link.lax]});expect(landing.status).toBe(200);
   const continuation=staged.headers.location.replace('/callback/landing/','/callback/continue/');
   const notAuthenticated=await request('GET',continuation,{cookies:[link.lax]});expect(notAuthenticated.status).toBe(403);
   const r=await request('GET',continuation,{cookies:[link.lax,link.authCookie]});expect(r.status).toBe(200);
   return {continuation,form:form(r),cookies:[link.lax,link.authCookie]};
  };
  return {app,sdk,a,b,count,connection,request,start,callback,logs:()=>logs,active,externalPending,hideRouter,setCalendarEvidence:v=>{calendarEvidence=v;},expire:()=>{timeOffset+=600001;}};
 }
 it('probe-only mode refuses native start and does not advertise or issue any OAuth link',async()=>{
  const f=await fixture({linksEnabled:false});
  try{
   expect((await f.request('GET',BASE+'/capabilities',{user:f.a})).status).toBe(503);
   expect((await f.request('POST',BASE+'/start',{user:f.a,data:{toolkit:'gmail',clientRequestId:randomUUID()}})).status).toBe(503);
   expect(f.count.links).toBe(0);expect(f.count.redeems).toBe(0);
   expect(await db.collection('composio_readonly_connection_attempts').countDocuments({owner:f.a.principal.owner})).toBe(0);
  }finally{await f.app.close();}
 },15000);
 it('refuses a fresh link when the router says disconnected but exact owner private list has an open account',async()=>{
  const f=await fixture();
  try{
   const existing=f.externalPending(f.a,'gmail');existing.status='ACTIVE';f.hideRouter.add(f.a.principal.owner+':gmail');
   const r=await f.request('POST',BASE+'/start',{user:f.a,data:{toolkit:'gmail',clientRequestId:randomUUID()}});
   expect(r.json()).toEqual({state:'unavailable'});
   expect(f.count.links).toBe(0);
   expect(await db.collection('composio_readonly_connection_attempts').countDocuments({owner:f.a.principal.owner})).toBe(0);
  }finally{await f.app.close();}
 },15000);
 it('configured Calendar is hidden and cannot issue a link without current exact read metadata and managed auth',async()=>{
  for(const calendarMode of ['mutation','latest','schema','auth']){
   const f=await fixture({calendarMode});
   try{
    const c=await f.request('GET',BASE+'/capabilities?clientCapabilityVersion=2',{user:f.a});
    expect(c.status).toBe(200);expect(c.json().toolkits).toEqual(['gmail','github']);
    const r=await f.request('POST',BASE+'/start',{user:f.a,data:{toolkit:'googlecalendar',clientRequestId:randomUUID()}});
    expect(r.json()).toEqual({state:'unavailable'});expect(f.count.links).toBe(0);
    expect(await db.collection('composio_readonly_connection_attempts').countDocuments({owner:f.a.principal.owner})).toBe(0);
   }finally{await f.app.close();}
  }
 },30000);
 it('fresh Calendar metadata revocation between native start and browser confirmation prevents provider link',async()=>{
  const f=await fixture({calendarMode:'valid'});
  try{
   expect((await f.request('GET',BASE+'/capabilities?clientCapabilityVersion=2',{user:f.a})).json().toolkits).toContain('googlecalendar');
   expect((await f.start(f.a,'googlecalendar',undefined,()=>f.setCalendarEvidence('mutation'))).status).toBe(403);
   expect(f.count.links).toBe(0);
  }finally{await f.app.close();}
 },30000);
 it('verified Calendar links only after actual runtime metadata and reads with exact owner/account/concrete version',async()=>{
  const f=await fixture({calendarMode:'valid'});
  try{
   for(const suffix of ['', '?clientCapabilityVersion=1']){
    const old=await f.request('GET',BASE+'/capabilities'+suffix,{user:f.a});
    expect(old.status).toBe(200);expect(old.json()).toMatchObject({version:1,toolkits:['gmail','github']});
   }
   for(const suffix of ['?clientCapabilityVersion=3','?clientCapabilityVersion=2&clientCapabilityVersion=1','?clientCapabilityVersion=2&extra=true']){
    expect((await f.request('GET',BASE+'/capabilities'+suffix,{user:f.a})).status).toBe(400);
   }
   const modern=await f.request('GET',BASE+'/capabilities?clientCapabilityVersion=2',{user:f.a});
   expect(modern.status).toBe(200);expect(modern.json()).toMatchObject({version:1,toolkits:['gmail','github','googlecalendar']});
   const a=await f.start(f.a,'googlecalendar'),cb=await f.callback(a);
   expect((await f.request('POST',cb.continuation,{cookies:cb.cookies,data:cb.form})).status).toBe(200);
   const result=await f.request('POST','/v1/composio/execute',{user:f.a,data:{tool:'GOOGLECALENDAR_EVENTS_LIST',arguments:{calendar_id:'primary',max_results:4}}});
   expect(result.status).toBe(200);expect(result.json()).toMatchObject({successful:true,resultType:'completed'});
   expect(f.sdk.tools.execute).toHaveBeenCalledExactlyOnceWith('GOOGLECALENDAR_EVENTS_LIST',{userId:f.a.principal.owner,connectedAccountId:a.state.id,version:'20261221_00',
     arguments:{calendar_id:'primary',max_results:4},allowTracing:false},expect.objectContaining({maxRetries:0}));
   const denied=await f.request('POST','/v1/composio/execute',{user:f.a,data:{tool:'GOOGLECALENDAR_CREATE_EVENT',arguments:{}}});
   expect(denied.status).toBe(428);
   const swapped=await f.request('POST','/v1/composio/execute',{user:f.b,data:{tool:'GOOGLECALENDAR_EVENTS_LIST',arguments:{calendar_id:'primary'}}});
   expect(swapped.status).toBe(409);expect(f.sdk.tools.execute).toHaveBeenCalledTimes(1);
  }finally{await f.app.close();}
 },30000);
 it('two actual TLS browser/native flows with purpose-bound OTP, forwarded-link denial and one-use redemption',async()=>{
  const f=await fixture();
  try{
   const caps=await f.request('GET',BASE+'/capabilities',{user:f.a});expect(caps.json()).toMatchObject({version:1,readOnlyConnect:true,toolkits:['gmail','github'],capabilities:{readOnlyConnect:true,reconnect:false,disconnect:false,cloudWrites:false,gmailDraft:false,gmailSend:false}});
   const a=await f.start(f.a,'gmail',f.b);expect(f.count.email).toBe(1);expect(f.count.links).toBe(1);expect(f.count.emptyChecks).toBeGreaterThan(0);
   const wrongStatus=await f.request('GET',BASE+'/status/'+a.receipt.attemptId,{user:f.b});expect(wrongStatus.json()).toEqual({state:'unavailable'});
   expect(await readOnlyConnectionProofAllowed(db,{status:'connected',owner:f.a.principal.owner,toolkit:'gmail',accountId:a.state.id,sessionId:'sess_'+f.a.principal.accountId})).toBe(false);
   const cb=await f.callback(a),r=await Promise.all([1,2].map(()=>f.request('POST',cb.continuation,{cookies:cb.cookies,data:cb.form})));
   expect(r.filter(v=>v.status===200)).toHaveLength(1);expect(f.count.redeems).toBe(1);
   const status=await f.request('GET',BASE+'/status/'+a.receipt.attemptId,{user:f.a});expect(status.json().state).toBe('verified_active');
   const read=await f.request('GET','/v1/composio/toolkit-status?toolkit=gmail',{user:f.a});expect(read.json().connectionState).toBe('connected');
   expect(await db.collection('composio_readonly_connection_callbacks').countDocuments({_id:a.receipt.attemptId})).toBe(0);
   expect(f.logs()).not.toContain(a.state.uri);
   expect(f.logs()).not.toContain('123456');
   const b=await f.start(f.b,'gmail'),cbB=await f.callback(b);
   expect((await f.request('POST',cbB.continuation,{cookies:cbB.cookies,data:cbB.form})).status).toBe(200);
   expect(f.count.redeems).toBe(2);expect(b.state.owner).toBe(f.b.principal.owner);
   expect(b.state.id).not.toBe(a.state.id);
   expect((await f.request('GET','/v1/composio/toolkit-status?toolkit=gmail',{user:f.b})).json().connectionState).toBe('connected');
   const send=await f.request('POST','/v1/composio/execute',{user:f.a,data:{tool:'GMAIL_SEND_EMAIL',arguments:{body:'fixture'}}});
   expect(send.status).toBe(428);
  }finally{await f.app.close();}
 },30000);
 it('swapped same-owner toolkit URI quarantines every owner read, not other owners, even after expected account expiry',async()=>{
  const f=await fixture();
  try{
   const other=await f.start(f.b,'github'),otherCallback=await f.callback(other);
   expect((await f.request('POST',otherCallback.continuation,{cookies:otherCallback.cookies,data:otherCallback.form})).status).toBe(200);
   const a=await f.start(f.a,'gmail');
   const swapped=f.externalPending(f.a,'github');
   const cb=await f.callback({...a,state:swapped});
   expect((await f.request('POST',cb.continuation,{cookies:cb.cookies,data:cb.form})).status).toBe(409);
   expect(swapped.status).toBe('ACTIVE');
   expect((await f.request('GET','/v1/composio/toolkit-status?toolkit=github',{user:f.a})).json().connectionState).toBe('unknown');
   expect((await f.request('GET','/v1/composio/toolkit-status?toolkit=github',{user:f.b})).json().connectionState).toBe('connected');
   const stored=await db.collection('composio_readonly_connection_attempts').findOne({_id:a.receipt.attemptId});
   expect(stored.state).toBe('quarantined');
   a.state.status='EXPIRED';f.expire();
   // A terminal receipt for the expected Gmail account is not proof that
   // the unexpected active GitHub receipt has been individually reconciled.
   const blocked=await f.connection.start({principal:f.a.principal,toolkit:'gmail',clientRequestId:randomUUID(),
      sessionId:stored.sessionId,sessionPolicyFingerprint:stored.sessionPolicyFingerprint,previousAccountId:a.state.id});
   expect(blocked).toEqual({state:'busy'});
   expect((await db.collection('composio_readonly_connection_attempts').findOne({_id:a.receipt.attemptId})).unresolved).toBe(true);
   expect((await f.request('GET','/v1/composio/toolkit-status?toolkit=github',{user:f.a})).json().connectionState).toBe('unknown');
   expect((await f.request('GET','/v1/composio/toolkit-status?toolkit=github',{user:f.b})).json().connectionState).toBe('connected');
  }finally{await f.app.close();}
 },30000);
 it('wrong provider receipt cannot publish or release an active private read after redemption',async()=>{
  const f=await fixture({badReceipt:true});
  try{
   const a=await f.start(f.a),cb=await f.callback(a);
   expect((await f.request('POST',cb.continuation,{cookies:cb.cookies,data:cb.form})).status).toBe(409);
   expect(f.count.redeems).toBe(1);
   expect((await f.request('GET',BASE+'/status/'+a.receipt.attemptId,{user:f.a})).json().state).toBe('unknown');
   expect((await f.request('GET','/v1/composio/toolkit-status?toolkit=gmail',{user:f.a})).json().connectionState).toBe('unknown');
   expect((await f.request('POST',cb.continuation,{cookies:cb.cookies,data:cb.form})).status).toBe(409);
   expect(f.count.redeems).toBe(1);
  }finally{await f.app.close();}
 },30000);
});
