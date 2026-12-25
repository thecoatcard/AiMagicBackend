import Fastify from 'fastify';
import { randomBytes,randomUUID } from 'node:crypto';
import { MongoClient,ObjectId } from 'mongodb';
import { afterAll,beforeAll,describe,expect,it,vi } from 'vitest';
const fixture=vi.hoisted(()=>({db:null}));
vi.mock('../../src/db/client.js',()=>({getDb:async()=>fixture.db}));
import { composioRoutes } from '../../src/routes/composio.js';
import { createStagingConnectionCapability } from '../../src/routes/composioStagingConnectionAdapter.js';
import { composioConnectionCallbackRoutes } from '../../src/routes/composioConnectionCallbackRoutes.js';

const uri=process.env.FLOW_TASK_DELETE_TEST_MONGO;
const local=typeof uri==='string'&&/^mongodb:\/\/127\.0\.0\.1:\d+\/?$/.test(uri);
const origin='https://stage.fixture.invalid',host='stage.fixture.invalid';
const stage={kind:'staging',id:'fixture-stage',issuer:origin,reviewOrigin:origin,rpId:host,callbackOrigin:origin};
const secret=randomBytes(32);

describe.skipIf(!local)('actual staging OAuth routes with disposable Mongo and synthetic provider/independent browser identity',()=>{
  const name='flow_composio_callback_test_'+randomUUID().replaceAll('-','');
  let mongo,db;
  beforeAll(async()=>{mongo=await MongoClient.connect(uri);db=mongo.db(name);fixture.db=db;});
  afterAll(async()=>{if(db?.databaseName.startsWith('flow_composio_callback_test_'))await db.dropDatabase();await mongo?.close();fixture.db=null;});
  it('default capability remains disabled and invalid stage/origin fails closed',async()=>{
    expect(createStagingConnectionCapability()).toBeNull();
    expect(createStagingConnectionCapability({stage:{...stage,callbackOrigin:'http://stage.fixture.invalid'}})).toBeNull();
    const app=Fastify();await app.register(composioConnectionCallbackRoutes,{});
    try{expect((await app.inject({url:'/v2/composio/connection/callback/'+ 'A'.repeat(43)})).statusCode).toBe(503);}finally{await app.close();}
  });
  it('pre-registers pinned callback, independently verifies owner/non-owner exact private target, blocks premature ACTIVE and replay',async()=>{
    const A={accountId:String(new ObjectId()),installationId:'install-a',product:'flow',email:'owner-fixture@example.invalid',role:'owner'};
    const B={accountId:String(new ObjectId()),installationId:'install-b',product:'flow',email:'normal-fixture@example.invalid',role:'user'};
    const principal=u=>({owner:'aimagic_'+u.accountId,accountId:u.accountId,installationId:u.installationId,sessionEpoch:u.installationId,product:u.product});
    const users=[A,B],nativeTokens=new Map(),browserTokens=new Map(),revoked=new Set();
    await db.collection('users').insertMany(users.map(u=>({_id:new ObjectId(u.accountId),email:u.email,status:'active'})));
    for(const u of users){u.token=randomBytes(32).toString('base64url');u.browser=randomBytes(32).toString('base64url');u.csrf=randomBytes(32).toString('base64url');nativeTokens.set(u.token,u);browserTokens.set(u.browser,u);}
    const sessions=new Map(),active=new Set(),revisions=new Map(),linkCalls=[],readCalls=[],providerObservations=[];
    const accountForOwner=owner=>'ca_'+owner.slice(-24);
    function sessionFor(owner){
      const sessionId='trs_'+owner.slice(-24);
      if(sessions.has(sessionId))return sessions.get(sessionId);
      const session={sessionId,config:{user_id:owner,instant:false,multi_account:{enable:false}},
        toolkits:async()=>({items:[{slug:'gmail',name:'Gmail',isNoAuth:false,connection:active.has(owner)?{isActive:true,connectedAccount:{id:accountForOwner(owner),status:'ACTIVE'}}:{isActive:false}}],cursor:null,totalPages:1}),
        authorize:async(toolkit,options,requestOptions)=>{
          expect(toolkit).toBe('gmail');expect(options.experimental).toEqual({accountType:'PRIVATE'});expect(requestOptions.maxRetries).toBe(0);
          const parsed=new URL(options.callbackUrl);expect(parsed.origin).toBe(origin);expect(parsed.pathname).toMatch(/^\/v2\/composio\/connection\/callback\/[A-Za-z0-9_-]{43}$/);
          const row=await db.collection('composio_connection_attempts').findOne({_id:owner+':gmail'});
          expect(row.state).toBe('link_requested');expect(row.callbackUrlHash).toMatch(/^[a-f0-9]{64}$/);expect(row.callbackCorrelationHash).toMatch(/^[a-f0-9]{64}$/);
          expect(JSON.stringify(row)).not.toContain(parsed.pathname.split('/').at(-1));linkCalls.push({owner,callbackPath:parsed.pathname});
          return {id:accountForOwner(owner),status:'INITIATED',redirectUrl:'https://connect.composio.dev/link/'+accountForOwner(owner)};
        }};
      sessions.set(sessionId,session);return session;
    }
    const sdk={create:async(owner,policy)=>{expect(policy.instant).toBe(false);return sessionFor(owner);},use:async(id)=>sessions.get(id),
      connectedAccounts:{list:async({userIds,toolkitSlugs,accountType,statuses})=>{
        expect(accountType).toBe('PRIVATE');expect(toolkitSlugs).toEqual(['gmail']);const [owner]=userIds;providerObservations.push(owner);
        return {items:active.has(owner)?[{id:accountForOwner(owner),toolkit:{slug:'gmail'},status:'ACTIVE',isDisabled:false,userId:owner,experimental:{accountType:'PRIVATE'},updatedAt:revisions.get(owner)}]:[],nextCursor:null};
      }},tools:{getRawComposioToolBySlug:async tool=>({slug:tool,toolkit:{slug:'gmail'},version:'v1',tags:['readOnlyHint'],inputParameters:{type:'object',properties:{query:{type:'string'},max_results:{type:'integer'}}}}),
        execute:async(tool,args)=>{readCalls.push({tool,owner:args.userId,account:args.connectedAccountId});return {successful:true,data:{messages:[{id:'synthetic-fixture'}]}};}}};
    const validateIdentity=async token=>{const u=nativeTokens.get(token);return u&&!revoked.has(u.accountId)?{valid:true,accountId:u.accountId,verifiedAccountId:u.accountId,email:u.email,installationId:u.installationId,product:u.product,role:u.role}:null;};
    const authorizeBrowserCallback=async(req,{principal:expected,phase,csrf})=>{
      const token=/^fixture_browser=([A-Za-z0-9_-]+)$/.exec(req.headers.cookie??'')?.[1];
      const u=browserTokens.get(token);
      if(!u||revoked.has(u.accountId)||u.accountId!==expected.accountId||phase==='post'&&csrf!==u.csrf)return null;
      return {principal:principal(u),verifiedBrowserAccountId:u.accountId,csrfToken:u.csrf};
    };
    const reauthorizeInstallation=async p=>{const u=users.find(u=>u.accountId===p.accountId&&u.installationId===p.installationId);return u&&!revoked.has(u.accountId)?principal(u):null;};
    const capability=createStagingConnectionCapability({db,client:sdk,stage,attemptSecret:secret,authorizeBrowserCallback,reauthorizeInstallation});
    expect(capability).not.toBeNull();await capability.ensureReady();
    const app=Fastify({trustProxy:addr=>addr==='127.0.0.1'});
    await app.register(async instance=>{
      instance.addHook('preHandler',async request=>{const live=await validateIdentity(request.headers.authorization?.slice(7));request.user=live?{...live,sessionVersion:'v2'}:null;});
      await instance.register(composioRoutes,{client:sdk,connectionAttemptCapability:capability.connectionAttemptCapability,validateConnectionIdentity:validateIdentity});
    });
    await app.register(composioConnectionCallbackRoutes,capability.callbackRoutesOptions);
    const native=(u,url,method='GET',payload)=>app.inject({url,method,headers:{authorization:'Bearer '+u.token},payload});
    const browser=(u,url,{method='GET',payload,remoteAddress='127.0.0.1',headers={}}={})=>app.inject({url,method,remoteAddress,
      headers:{host,'x-forwarded-proto':'https',...(u&&{cookie:'fixture_browser='+u.browser}),...headers},payload});
    const form=(u,path,csrf=u.csrf,headers={})=>browser(u,path+'/confirm',{method:'POST',payload:'csrf='+encodeURIComponent(csrf),headers:{origin,'sec-fetch-site':'same-origin','content-type':'application/x-www-form-urlencoded',...headers}});
    const requestLink=u=>native(u,'/v1/composio/connect-attempt','POST',{toolkit:'gmail',clientRequestId:randomUUID()});
    const status=u=>native(u,'/v1/composio/toolkit-status?toolkit=gmail&readProof=1');
    const read=u=>native(u,'/v1/composio/execute','POST',{tool:'GMAIL_FETCH_EMAILS',arguments:{query:'subject:fixture',max_results:1}});
    try{
      const a=await requestLink(A),b=await requestLink(B);expect(a.statusCode).toBe(200);expect(b.statusCode).toBe(200);
      expect(a.json().state).toBe('callback_ready');expect(b.json().state).toBe('callback_ready');
      expect(linkCalls).toHaveLength(2);expect(linkCalls[0].owner).not.toBe(linkCalls[1].owner);
      const pathA=linkCalls.find(x=>x.owner===principal(A).owner).callbackPath,pathB=linkCalls.find(x=>x.owner===principal(B).owner).callbackPath;
      expect(JSON.stringify(a.json())).not.toContain(pathA.split('/').at(-1));expect(JSON.stringify(b.json())).not.toContain(pathB.split('/').at(-1));
      // Synthetic provider has activated both accounts before redirect. Neither
      // private connection is usable until its exact browser verification.
      active.add(principal(A).owner);active.add(principal(B).owner);revisions.set(principal(A).owner,new Date().toISOString());revisions.set(principal(B).owner,new Date().toISOString());
      expect((await status(A)).json().connectionState).toBe('unknown');expect((await status(B)).json().connectionState).toBe('unknown');
      expect((await read(A)).statusCode).toBe(409);expect((await read(B)).statusCode).toBe(409);expect(readCalls).toHaveLength(0);
      expect((await requestLink(A)).json().state).toBe('busy');expect(linkCalls).toHaveLength(2);
      const observations=providerObservations.length;
      const landing=await browser(null,pathA+'?connected_account_id=forged&status=success',{headers:{'sec-fetch-site':'cross-site'}});
      expect(landing.statusCode).toBe(200);expect(landing.body).toContain('Continue to verification');expect(landing.body).not.toContain('forged');
      expect((await browser(null,pathA+'/confirm')).statusCode).toBe(403);
      expect((await browser(B,pathA+'/confirm')).statusCode).toBe(403);
      expect((await browser(A,pathA+'/confirm',{remoteAddress:'203.0.113.1'})).statusCode).toBe(403);
      expect((await browser(A,pathA+'/confirm',{headers:{host:'wrong.invalid'}})).statusCode).toBe(403);
      expect((await browser(A,pathA+'/confirm',{headers:{authorization:'Bearer '+A.token}})).statusCode).toBe(403);
      const page=await browser(A,pathA+'/confirm',{headers:{'sec-fetch-site':'same-origin'}});
      expect(page.statusCode).toBe(200);expect(page.body).toContain('Verify this connection');expect(page.headers['cache-control']).toBe('private, no-store');
      expect((await form(A,pathA,'wrong')).statusCode).toBe(403);
      expect((await form(A,pathA,A.csrf,{origin:'https://wrong.invalid'})).statusCode).toBe(403);
      expect(providerObservations).toHaveLength(observations);
      const [one,two]=await Promise.all([form(A,pathA),form(A,pathA)]);
      expect([one.statusCode,two.statusCode]).toContain(200);expect(providerObservations).toHaveLength(observations+1);
      expect((await status(A)).json().connectionState).toBe('connected');expect((await status(B)).json().connectionState).toBe('unknown');
      expect((await read(A)).statusCode).toBe(200);expect(readCalls[0]).toEqual({tool:'GMAIL_FETCH_EMAILS',owner:principal(A).owner,account:accountForOwner(principal(A).owner)});
      expect((await form(A,pathB)).statusCode).toBe(403);expect((await form(B,pathB)).statusCode).toBe(200);
      expect((await status(B)).json().connectionState).toBe('connected');expect((await read(B)).statusCode).toBe(200);
      expect(readCalls[1].owner).toBe(principal(B).owner);expect(readCalls[1].account).not.toBe(readCalls[0].account);
      expect(linkCalls).toHaveLength(2);
      // The same provider account ID with a changed or missing connection
      // revision cannot inherit the previously callback-confirmed authority.
      const ownerA=principal(A).owner, revisionA=revisions.get(ownerA);
      const rowA=await db.collection('composio_connection_attempts').findOne({_id:ownerA+':gmail'});
      expect(rowA.verifiedConnectionRevision).toBe(revisionA);
      const exactProof={status:'connected',owner:ownerA,sessionId:rowA.sessionId,toolkit:'gmail',accountId:rowA.providerAccountId,sessionPolicyFingerprint:rowA.sessionPolicyFingerprint,connectionRevision:revisionA};
      expect(await capability.connectionAttemptCapability.broker.allowsConnectedProof(exactProof)).toBe(true);
      for(const revision of ['2026-12-31T00:00:00.123Z',undefined]){
        revisions.set(ownerA,revision);
        expect((await status(A)).json().connectionState).toBe('unknown');
        expect((await read(A)).statusCode).toBe(409);
        expect(await capability.connectionAttemptCapability.broker.allowsConnectedProof({...exactProof,connectionRevision:revision})).toBe(false);
      }
      expect(readCalls).toHaveLength(2);expect(linkCalls).toHaveLength(2);
      revisions.set(ownerA,revisionA);
      expect((await status(A)).json().connectionState).toBe('connected');
      expect((await read(A)).statusCode).toBe(200);expect(readCalls).toHaveLength(3);
      revoked.add(B.accountId);expect((await form(B,pathB)).statusCode).toBe(403);expect((await status(B)).statusCode).toBe(403);
      const rows=await db.collection('composio_connection_attempts').find({}).toArray();
      expect(rows).toHaveLength(2);expect(rows.every(r=>r.state==='verified_active')).toBe(true);
    }finally{await app.close();}
  });
});
