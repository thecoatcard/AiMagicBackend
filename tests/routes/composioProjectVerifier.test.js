import Fastify from 'fastify';
import {afterAll,beforeAll,describe,it,expect} from 'vitest';
import {MongoClient} from 'mongodb';
import {createHash,generateKeyPairSync,randomBytes,randomUUID,sign} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import https from 'node:https';
import {Writable} from 'node:stream';
import {createProjectVerifierTrust,createProjectVerifierConnectionCapability} from '../../src/routes/composioProjectVerifier.js';
import {composioProjectVerifierRoutes,projectVerifierCapabilityRoutes} from '../../src/routes/composioProjectVerifierRoutes.js';

const BASE='/v3/composio/project-verifier',origin='https://review.fixture.invalid',host=new URL(origin).host,uri=process.env.GATEWAY_TEST_ACTION_MONGO_URL;
const sha=v=>createHash('sha256').update(v).digest('hex'),random=()=>randomBytes(32).toString('base64url');
const keys=()=>generateKeyPairSync('ed25519');
const pub=k=>k.publicKey.export({format:'pem',type:'spki'}),keyHash=k=>sha(k.publicKey.export({format:'der',type:'spki'}));
const signed=(key,domain,tuple)=>sign(null,Buffer.from(domain+'\0'+JSON.stringify(tuple)),key.privateKey).toString('base64url');
const ids=()=>{const accountId=randomBytes(12).toString('hex'),installationId=randomUUID();return {owner:'aimagic_'+accountId,accountId,installationId,sessionEpoch:installationId,product:'flow'};};

describe('unmounted production-shaped local verifier capability',()=>{
 it('fails closed without branded independently signed local trust',async()=>{
  expect(createProjectVerifierTrust({})).toBeNull();
  expect(await createProjectVerifierConnectionCapability({trust:{descriptor:{realm:'local-fixture'},isCurrent:()=>true}})).toBeNull();
  const app=Fastify({disableRequestLogging:true});await app.register(composioProjectVerifierRoutes);
  try{expect((await app.inject({url:BASE+'/callback?session_uri='+random()})).statusCode).toBe(503);}finally{await app.close();}
 });
});

describe.skipIf(!uri)('actual local HTTPS Fastify and majority Mongo verifier',()=>{
 let mongo,db,dbName,cert,tmp,clock=Date.now();
 beforeAll(async()=>{
  // Never use app configuration or credentials. Exact known disposable loopback
  // replica only. Unique namespace, no data from other fixtures.
  expect(uri).toBe('mongodb://127.0.0.1:37151/?replicaSet=qa14&directConnection=true');
  mongo=new MongoClient(uri,{serverSelectionTimeoutMS:5000});await mongo.connect();
  const hello=await mongo.db('admin').command({hello:1});expect(hello).toMatchObject({setName:'qa14',isWritablePrimary:true,hosts:['127.0.0.1:37151']});
  dbName='aimagic_verifier_fixture_'+randomBytes(14).toString('hex');db=mongo.db(dbName);
  await db.collection('fixture_marker').insertOne({_id:dbName,purpose:'synthetic-project-verifier'});
  tmp=mkdtempSync(join(tmpdir(),'flow-project-verifier-'));
  const openssl=process.env.AIMAGIC_TEST_OPENSSL??'openssl';execFileSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(tmp,'key.pem'),'-out',join(tmp,'cert.pem'),'-days','1','-subj','/CN='+host,'-addext','subjectAltName=DNS:'+host],{stdio:'ignore'});
  cert={key:readFileSync(join(tmp,'key.pem')),cert:readFileSync(join(tmp,'cert.pem'))};
 },20000);
 afterAll(async()=>{
  if(db&&dbName&&/^aimagic_verifier_fixture_[a-f0-9]{28}$/.test(dbName)&&await db.collection('fixture_marker').findOne({_id:dbName,purpose:'synthetic-project-verifier'}))await db.dropDatabase();
  await mongo?.close();
  if(tmp&&tmp.startsWith(join(tmpdir(),'flow-project-verifier-')))rmSync(tmp,{recursive:true,force:true});
 });
 async function fixture({wrongReceipt=false,failComplete=false,wrongAuthConfig=false,denyPolicy=false,denyBeforeLink=false,expireAtRedeem=false,wrongProfileSchema=false,wrongProfileOutput=false,late=false,dbOverride,expectCapabilityDenied=false,revokeAfterState}={}){
  const signer=keys(),providerSigner=keys(),authority=keys(),projectId='project_'+randomBytes(6).toString('hex');
  const inputSchema={type:'object',properties:{},required:[],additionalProperties:false},outputSchema={type:'object',properties:{accountLabel:{type:'string'}},required:['accountLabel'],additionalProperties:false};
  const canonical=x=>Array.isArray(x)?x.map(canonical):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
  const pins=['gmail','github'].map(x=>({toolkit:x,authConfigId:'config_'+x,policyDigest:sha('policy-'+x),profile:x==='gmail'?{tool:'GMAIL_FIXTURE_PROFILE',version:'fixture-v1',inputSchemaSha256:sha(JSON.stringify(canonical(inputSchema))),outputSchemaSha256:sha(JSON.stringify(canonical(outputSchema)))}:null}));
  const d={v:1,realm:'local-fixture',projectId,reviewOrigin:origin,rpId:host,authorityIssuer:'https://authority.fixture.invalid',authorityAudience:'fixture-review',authorityKeySha256:keyHash(authority),providerKeySha256:keyHash(providerSigner),issuedAtMs:clock-1,expiresAtMs:clock+1200000,toolkits:pins};
  const tuple=[d.v,d.realm,d.projectId,d.reviewOrigin,d.rpId,d.authorityIssuer,d.authorityAudience,d.authorityKeySha256,d.providerKeySha256,d.issuedAtMs,d.expiresAtMs,pins.map(p=>[p.toolkit,p.authConfigId,p.policyDigest,p.profile===null?null:Object.values(p.profile)])];
  const trust=createProjectVerifierTrust({descriptor:d,signature:signed(signer,'aimagic-project-verifier/local-v1/descriptor',tuple),publicKeyPem:pub(signer),providerPublicKeyPem:pub(providerSigner),uriKey:randomBytes(32),nonceKey:randomBytes(32),now:()=>clock});
  expect(trust).toBeTruthy();
  const a=ids(),b=ids(),principals=[a,b],active=new Map(principals.map(p=>[p.owner,true])),browser=new Map(),states=new Map(),counts={link:0,redeem:0,attest:0,profile:0},revision='2026-12-24T12:00:00.123456Z';
  for(const p of principals){for(const suffix of ['one','two']){const cookie=random();browser.set(cookie,{principal:p,browserSessionRef:random(),csrfToken:random()});}}
  const browserA=[...browser.entries()].filter(([,v])=>v.principal===a),browserB=[...browser.entries()].filter(([,v])=>v.principal===b);
  const entries=pins.map(p=>[p.toolkit,p.authConfigId]).sort((a,b)=>a[0].localeCompare(b[0]));
  const config=p=>({auth_configs:Object.fromEntries(entries),instant:false,user_id:p.owner});
  const fingerprint=p=>sha(JSON.stringify([1,config(p)]));
  const state=(owner,toolkit)=>states.get(owner+':'+toolkit);
  const providerRows=(query)=>{
   const owner=query.userIds?.[0];const out=[];
   for(const [k,s] of states){if(k!==owner+':'+s.toolkit||!query.toolkitSlugs.includes(s.toolkit)||query.statuses&&!query.statuses.includes(s.status))continue;
    out.push({id:s.id,toolkit:{slug:s.toolkit},authConfig:{id:wrongAuthConfig&&s.status==='ACTIVE'?'other_config':'config_'+s.toolkit},isDisabled:false,status:s.status,updatedAt:revision,userId:owner,experimental:{accountType:'PRIVATE'}});
   }return out;
  };
  const sdk={tools:{getRawComposioToolBySlug:async(tool,version,opts)=>{expect(tool).toBe('GMAIL_FIXTURE_PROFILE');expect(version).toEqual({version:'fixture-v1'});expect(opts.maxRetries).toBe(0);return {slug:tool,toolkit:{slug:'gmail'},version:'fixture-v1',inputParameters:inputSchema,outputParameters:wrongProfileSchema?{type:'string'}:outputSchema};},
   execute:async(tool,params,opts)=>{expect(tool).toBe('GMAIL_FIXTURE_PROFILE');expect(params.arguments).toEqual({});expect(params.version).toBe('fixture-v1');expect(params.allowTracing).toBe(false);expect(opts.maxRetries).toBe(0);const s=states.get(params.userId+':gmail');expect(s.id).toBe(params.connectedAccountId);expect(s.status).toBe('ACTIVE');counts.profile++;return {successful:true,error:null,data:{accountLabel:wrongProfileOutput?'not-verified':'profile@synthetic.invalid'}};}},
  use:async(sessionId,_unused,opts)=>{
   expect(opts.maxRetries).toBe(0);const p=principals.find(p=>'sess_'+p.accountId===sessionId);expect(p).toBeTruthy();
   return {sessionId,configVersion:1,config:config(p),toolkits:async(query)=>({items:query.toolkits.map(toolkit=>{const s=state(p.owner,toolkit);return {slug:toolkit,isNoAuth:false,connection:{isActive:s?.status==='ACTIVE',connectedAccount:s?{id:s.id,status:s.status}:null}};})}),
    authorize:async(toolkit,options,opts)=>{expect(opts.maxRetries).toBe(0);expect(options).toEqual({experimental:{accountType:'PRIVATE'}});counts.link++;
     const id='account_'+randomBytes(8).toString('hex'),sessionUri='opaque-fixture-'+random();states.set(p.owner+':'+toolkit,{id,toolkit,status:'INITIATED',sessionUri});
     return {id,status:'INITIATED',redirectUrl:'https://connect.composio.dev/link/'+random()};
    }};
  },connectedAccounts:{list:async(query,opts)=>{expect(opts.maxRetries).toBe(0);expect(query.accountType).toBe('PRIVATE');return {items:providerRows(query),nextCursor:null};},
   completeAuth:async(params,opts)=>{expect(opts.maxRetries).toBe(0);counts.redeem++;const s=[...states.values()].find(v=>v.sessionUri===params.sessionUri);expect(s).toBeTruthy();expect(states.get(params.userId+':'+s.toolkit)).toBe(s);
    if(failComplete)throw Error('synthetic unknown');s.status='ACTIVE';if(late)clock+=600001;
    return {connectedAccountId:wrongReceipt?'wrong_account':s.id,toolkitSlug:s.toolkit};
   }}};
  let redeemProofs=0;const authBrowser=async(req,{principal,csrf,phase,setupHandle,attemptId})=>{expect(principal).toBeTruthy();expect(attemptId).toBeTruthy();if(phase.startsWith('setup'))expect(setupHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);if(expireAtRedeem&&phase==='callback-post'&&redeemProofs===2){clock+=10001;redeemProofs++;}const found=browser.get(req.headers.cookie?.split(';').map(x=>x.trim()).find(x=>x.startsWith('fixture='))?.slice(8));return found&&(!principal||principal.owner===found.principal.owner)&&(!csrf||csrf===found.csrfToken)&&active.get(found.principal.owner)?structuredClone(found):null;};
  const storage=dbOverride??(revokeAfterState?{client:db.client,databaseName:db.databaseName,collection(name){
   const actual=db.collection(name);if(name!=='project_verifier_attempts')return actual;
   return new Proxy(actual,{get(target,key){if(key==='updateOne')return async(...args)=>{const receipt=await target.updateOne(...args);if(receipt.matchedCount===1&&args[1]?.$set?.state===revokeAfterState)active.set(a.owner,false);return receipt;};const value=target[key];return typeof value==='function'?value.bind(target):value;}});
  }}:db);
  const capability=await createProjectVerifierConnectionCapability({db:storage,client:sdk,trust,now:()=>clock,reauthorizeInstallation:async p=>active.get(p.owner)?structuredClone(p):null,authorizeBrowser:authBrowser,verifyProjectPolicy:async scope=>{
   counts.attest++;const claim={...scope,issuedAtMs:clock-1,expiresAtMs:clock+10000};if(denyPolicy&&scope.purpose==='after-redeem'||denyBeforeLink&&scope.purpose==='before-link')claim.policyDigest=sha('bad');if(scope.purpose==='before-redeem')redeemProofs++;
   return {claim,signature:signed(providerSigner,'aimagic-project-verifier/local-v1/provider',[...Object.values(claim)],)};
  }});
  if(expectCapabilityDenied)return {capability,counts};
  expect(capability).toBeTruthy();
  let logs='';const sink=new Writable({write(chunk,_enc,done){logs+=chunk.toString();done();}});
  const cookies=new Map();const app=Fastify({https:cert,disableRequestLogging:true,logger:{level:'info',stream:sink}});
  await app.register(composioProjectVerifierRoutes,{capability,authorizeNative:async req=>principals.find(p=>req.headers.authorization==='Bearer '+p.installationId)??null,
   resolveNativeSession:async p=>({sessionId:'sess_'+p.accountId,sessionPolicyFingerprint:fingerprint(p)})});
  await app.listen({host:'127.0.0.1',port:0});const port=app.server.address().port;
  function request(method,path,{cookie,principal,data,headers={}}={}){
   const payload=data===undefined?null:principal?JSON.stringify(data):new URLSearchParams(data).toString();
   return new Promise((resolve,reject)=>{const req=https.request({hostname:'127.0.0.1',port,servername:host,ca:cert.cert,path,method,headers:{host,...(cookie&&{cookie:'fixture='+cookie+(cookies.has(cookie)?'; '+cookies.get(cookie):'')}),...(principal&&{authorization:'Bearer '+principal.installationId}),...(payload!==null&&{'content-type':principal?'application/json':'application/x-www-form-urlencoded','content-length':Buffer.byteLength(payload)}),...(method==='POST'&&!principal&&{'origin':origin,'sec-fetch-site':'same-origin'}),...headers}},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>{const set=res.headers['set-cookie']?.find(value=>value.startsWith('__Host-aimagic-project-link='));if(cookie&&set){expect(set).toContain('Secure; HttpOnly; SameSite=Strict; Path=/');cookies.set(cookie,set.split(';')[0]);}resolve({status:res.statusCode,headers:res.headers,body,json:()=>JSON.parse(body)});});});req.on('error',reject);if(payload!==null)req.write(payload);req.end();});
  }
  const start=(p=a,toolkit='gmail')=>request('POST',BASE+'/start',{principal:p,data:{toolkit,clientRequestId:randomUUID()}});
  const form=r=>Object.fromEntries(['nonce','csrf'].map(k=>[k,new RegExp('name="'+k+'" value="([^"]+)"').exec(r.body)?.[1]]));
  const getSetup=async(r,cookie=browserA[0][0])=>request('GET',new URL(r.json().setupUrl).pathname,{cookie});
  const postSetup=(r,f,cookie=browserA[0][0])=>request('POST',new URL(r.json().setupUrl).pathname,{cookie,data:form(f)});
  const link=async()=>{const r=await start(),f=await getSetup(r);expect(f.status).toBe(200);const issued=await postSetup(r,f);expect(issued.status).toBe(303);return r;};
  const stage=(p=a,toolkit='gmail')=>request('GET',BASE+'/callback?session_uri='+encodeURIComponent(state(p.owner,toolkit).sessionUri));
  const continuation=st=>st.headers.location.replace('/callback/landing/','/callback/continue/');
  const cbGet=async(st,cookie=browserA[0][0])=>{
   const landing=await request('GET',st.headers.location,{headers:{'sec-fetch-site':'cross-site'}});expect(landing.status).toBe(200);expect(landing.body).toContain('href="'+continuation(st)+'"');expect(landing.body).not.toContain('name="csrf"');
   return request('GET',continuation(st),{cookie,headers:{'sec-fetch-site':'same-origin'}});
  };
  const cbPost=(st,f,cookie=browserA[0][0])=>request('POST',continuation(st),{cookie,data:form(f)});
  return {app,capability,a,b,browserA,browserB,active,counts,start,link,getSetup,postSetup,stage,cbGet,cbPost,request,states,projectId,logs:()=>logs,state};
 }
 it('never mounts an actually branded signed local fixture capability on the production route, even with explicit flags and callbacks',async()=>{
  const f=await fixture();const app=Fastify({disableRequestLogging:true});
  let calls=0;
  await app.register(projectVerifierCapabilityRoutes,{enabled:true,expectedOrigin:f.capability.trust.descriptor.reviewOrigin,
   expectedProjectId:f.projectId,trustProxyTls:true,capability:f.capability,bootstrap:f.capability.trust,
   authorizeNative:async()=>{calls++;return f.a;},resolveNativeSession:async()=>{calls++;return {};},
   verifyExternalReviewAuthority:async()=>{calls++;return true;}});
  try{
   const response=await app.inject({url:BASE+'/callback?session_uri='+random(),headers:{host,'x-forwarded-proto':'https'}});
   expect(response.statusCode).toBe(503);expect(response.json()).toEqual({state:'unavailable'});
   expect(calls).toBe(0);expect(f.counts.link+f.counts.redeem+f.counts.profile).toBe(0);
  }finally{await app.close();await f.app.close();}
 });
 it('pre-link independent browser, cross-toolkit owner lock, same browser callback, concurrent one redemption and no sensitive URI logs',async()=>{
  const f=await fixture();try{
   const starts=await Promise.all([f.start(f.a,'gmail'),f.start(f.a,'github')]);
   const ready=starts.find(r=>r.json().state==='prepared'),busy=starts.find(r=>r.json().state==='busy');expect(ready&&busy).toBeTruthy();expect(f.counts.link).toBe(0);expect(ready.body).not.toContain('connect.composio.dev');
   const tk=ready.json().toolkit;
   expect((await f.getSetup(ready,f.browserB[0][0])).status).toBe(403);
   const form=await f.getSetup(ready);expect(form.status).toBe(200);
   expect((await f.postSetup(ready,form,f.browserA[1][0])).status).toBe(403);
   const issued=await Promise.all([f.postSetup(ready,form),f.postSetup(ready,form)]);expect(issued.filter(r=>r.status===303)).toHaveLength(1);expect(f.counts.link).toBe(1);
   const staged=await f.stage(f.a,tk);expect(staged.status).toBe(303);const secret=f.state(f.a.owner,tk).sessionUri;
   expect(staged.headers.location).not.toContain(secret);expect(f.logs()).not.toContain(secret);expect(f.counts.redeem).toBe(0);
   const encrypted=await db.collection('project_verifier_callbacks').findOne({projectId:f.projectId});expect(JSON.stringify(encrypted)).not.toContain(secret);
   expect((await f.cbGet(staged,f.browserB[0][0])).status).toBe(403);
   expect((await f.cbGet(staged,f.browserA[1][0])).status).toBe(403);
   const verifiedForm=await f.cbGet(staged);expect(verifiedForm.status).toBe(200);
   expect((await f.cbPost(staged,verifiedForm,f.browserA[1][0])).status).not.toBe(200);
   const redeemed=await Promise.all([f.cbPost(staged,verifiedForm),f.cbPost(staged,verifiedForm)]);expect(redeemed.filter(r=>r.status===200)).toHaveLength(1);expect(f.counts.redeem).toBe(1);
   const record=await db.collection('project_verifier_attempts').findOne({projectId:f.projectId});expect(record).toMatchObject({state:'verified_active',unresolved:false,toolkit:tk});if(tk==='gmail'){expect(record.verifiedProfile).toMatchObject({tool:'GMAIL_FIXTURE_PROFILE',version:'fixture-v1'});expect(f.counts.profile).toBe(1);}else expect(record.verifiedProfile).toBeNull();expect(JSON.stringify(record)).not.toContain('profile@synthetic.invalid');expect(JSON.stringify(record)).not.toContain(secret);
   const replay=await f.stage(f.a,tk);expect(replay.status).toBe(403);expect(f.counts.redeem).toBe(1);expect(f.logs()).not.toContain(secret);
   expect((await f.request('GET',BASE+'/status/'+record.attemptId,{principal:f.b})).json().state).toBe('unavailable');
  }finally{await f.app.close();}
 },20000);
 for(const [label,opts] of [['wrong receipt',{wrongReceipt:true}],['unknown provider outcome',{failComplete:true}],['wrong active auth config',{wrongAuthConfig:true}],['independent policy mismatch',{denyPolicy:true}],['wrong profile schema',{wrongProfileSchema:true}],['wrong profile output',{wrongProfileOutput:true}],['late provider return',{late:true}]]){
  it(label+' is never verified or automatically replayed',async()=>{
   const f=await fixture(opts);try{const r=await f.link(),st=await f.stage(),form=await f.cbGet(st);expect(form.status).toBe(200);
    expect((await f.cbPost(st,form)).status).not.toBe(200);expect(f.counts.redeem).toBe(1);
    const again=await f.cbPost(st,form);expect(again.status).not.toBe(200);expect(f.counts.redeem).toBe(1);
    const doc=await db.collection('project_verifier_attempts').findOne({projectId:f.projectId});expect(doc.unresolved).toBe(true);expect(doc.state).not.toBe('verified_active');
    expect((await f.start(f.a,'github')).json().state).toBe('busy');
   }finally{await f.app.close();}
  },20000);
 }
 it('requires exact majority synthetic namespace marker before indexes or SDK',async()=>{
  const name='aimagic_verifier_fixture_'+randomBytes(14).toString('hex'),missing=mongo.db(name);
  try{
   const absent=await fixture({dbOverride:missing,expectCapabilityDenied:true});expect(absent.capability).toBeNull();expect(absent.counts.link+absent.counts.redeem+absent.counts.profile).toBe(0);
   expect(await missing.listCollections().toArray()).toEqual([]);
   await missing.collection('fixture_marker').insertOne({_id:name,purpose:'synthetic-project-verifier-negative'});
   const wrong=await fixture({dbOverride:missing,expectCapabilityDenied:true});expect(wrong.capability).toBeNull();expect(wrong.counts.link+wrong.counts.redeem+wrong.counts.profile).toBe(0);
   expect((await missing.listCollections().toArray()).map(row=>row.name)).toEqual(['fixture_marker']);
  }finally{
   // This name was allocated randomly by this exact test. If a red witness
   // created indexes before marker check, mark only our own known namespace.
   const collections=(await missing.listCollections().toArray()).map(x=>x.name);
   if(collections.length&&collections.every(x=>['fixture_marker','project_verifier_attempts','project_verifier_callbacks'].includes(x))&&!await missing.collection('fixture_marker').findOne({_id:name}))await missing.collection('fixture_marker').insertOne({_id:name,purpose:'synthetic-project-verifier-negative'});
   if(await missing.collection('fixture_marker').findOne({_id:name,purpose:'synthetic-project-verifier-negative'}))await missing.dropDatabase();
  }
 });
 for(const state of ['setup_bound','callback_bound','verified_active']){
  it('suppresses stale '+state+' response after actual majority CAS commit',async()=>{
   const f=await fixture({revokeAfterState:state});try{
    const start=await f.start(),setup=await f.getSetup(start);
    if(state==='setup_bound'){expect(setup.status).toBe(403);expect(setup.body).not.toContain('name="nonce"');expect(f.counts.link).toBe(0);}
    else{
     expect(setup.status).toBe(200);expect((await f.postSetup(start,setup)).status).toBe(303);
     const staged=await f.stage(),form=await f.cbGet(staged);
     if(state==='callback_bound'){expect(form.status).toBe(403);expect(form.body).not.toContain('name="csrf"');expect(f.counts.redeem).toBe(0);}
     else{expect(form.status).toBe(200);const result=await f.cbPost(staged,form);expect(result.status).toBe(409);expect(result.body).not.toContain('Connection verified');expect(f.counts.redeem).toBe(1);expect((await f.request('GET',BASE+'/status/'+start.json().attemptId,{principal:f.a})).json().state).toBe('unavailable');}
    }
    expect((await db.collection('project_verifier_attempts').findOne({projectId:f.projectId})).state).toBe(state);
   }finally{await f.app.close();}
  },20000);
 }
 it('requires actual observed pinned fixture profile for reviewed evidence and never promotes a legacy active record',async()=>{
  const f=await fixture();try{
   const gmail=await f.start(f.a,'gmail'),setup=await f.getSetup(gmail);expect((await f.postSetup(gmail,setup)).status).toBe(303);
   const staged=await f.stage(),form=await f.cbGet(staged);expect((await f.cbPost(staged,form)).status).toBe(200);
   const doc=await db.collection('project_verifier_attempts').findOne({projectId:f.projectId,toolkit:'gmail'});
   const proof={status:'connected',owner:doc.owner,toolkit:doc.toolkit,accountId:doc.expectedAccountId,sessionId:doc.sessionId,sessionPolicyFingerprint:doc.sessionPolicyFingerprint,connectionRevision:doc.verifiedConnectionRevision};
   expect(await f.capability.allowsConnectedProof({...proof,accountId:'legacy_active'})).toBe(false);
   expect(await f.capability.allowsReviewedProfile(proof)).toBe(true);
   const github=await f.start(f.a,'github'),gSetup=await f.getSetup(github);expect((await f.postSetup(github,gSetup)).status).toBe(303);
   const gStage=await f.stage(f.a,'github'),gForm=await f.cbGet(gStage);expect((await f.cbPost(gStage,gForm)).status).toBe(200);
   const g=await db.collection('project_verifier_attempts').findOne({projectId:f.projectId,toolkit:'github'});
   const gProof={status:'connected',owner:g.owner,toolkit:g.toolkit,accountId:g.expectedAccountId,sessionId:g.sessionId,sessionPolicyFingerprint:g.sessionPolicyFingerprint,connectionRevision:g.verifiedConnectionRevision};
   expect(g.verifiedProfile).toBeNull();expect(await f.capability.allowsConnectedProof(gProof)).toBe(true);expect(await f.capability.allowsReviewedProfile(gProof)).toBe(false);
   f.active.set(f.a.owner,false);expect(await f.capability.allowsConnectedProof(proof)).toBe(false);
  }finally{await f.app.close();}
 },20000);
 it('known pre-link no dispatch can release only its own owner fence and expose exact not_run status',async()=>{
  const f=await fixture({denyBeforeLink:true});try{
   const r=await f.start(),form=await f.getSetup(r);expect(form.status).toBe(200);expect((await f.postSetup(r,form)).status).toBe(403);expect(f.counts.link).toBe(0);
   const status=await f.request('GET',BASE+'/status/'+r.json().attemptId,{principal:f.a});expect(status.json().state).toBe('not_run');
   expect((await f.start(f.a,'github')).json().state).toBe('prepared');
  }finally{await f.app.close();}
 });
 it('signed proof expiry during final browser check records redeem_not_run, no effect, no new link',async()=>{
  const f=await fixture({expireAtRedeem:true});try{
   const r=await f.link(),st=await f.stage(),form=await f.cbGet(st);expect(form.status).toBe(200);
   expect((await f.cbPost(st,form)).status).toBe(409);expect(f.counts.redeem).toBe(0);
   const status=await f.request('GET',BASE+'/status/'+r.json().attemptId,{principal:f.a});expect(status.json().state).toBe('redeem_not_run');
   expect((await f.start(f.a,'github')).json().state).toBe('busy');
  }finally{await f.app.close();}
 });
 it('rejects revoked install, duplicate query, wrong origin and callback without pre-link, before any provider redemption',async()=>{
  const f=await fixture();try{
   const r=await f.start(),form=await f.getSetup(r);expect(form.status).toBe(200);
   f.active.set(f.a.owner,false);expect((await f.postSetup(r,form)).status).toBe(403);expect(f.counts.link).toBe(0);
   expect((await f.request('GET',BASE+'/callback?session_uri=one&session_uri=two')).status).toBe(403);
   const raw='opaque-fixture-'+random(),st=await f.request('GET',BASE+'/callback?session_uri='+raw);expect(st.status).toBe(303);
   expect((await f.cbGet(st,f.browserB[0][0])).status).toBe(403);expect(f.counts.redeem).toBe(0);
   expect((await f.request('GET',BASE+'/callback?session_uri='+raw,{headers:{'x-forwarded-proto':'https'}})).status).toBe(403);
   expect(f.logs()).not.toContain(raw);
  }finally{await f.app.close();}
 });
});
