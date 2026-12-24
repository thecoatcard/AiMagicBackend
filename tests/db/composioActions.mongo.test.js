import jwt from 'jsonwebtoken';
import { createReviewedComposioAdapter } from '../../src/routes/composioReviewedAdapter.js';
import Fastify from 'fastify';
import { composioActionRoutes } from '../../src/routes/composioActionRoutes.js';
import { createHash,generateKeyPairSync,randomBytes,randomUUID,sign } from 'node:crypto';
import { MongoClient,ObjectId } from 'mongodb';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createComposioActionLedger } from '../../src/db/composioActions.js';
import { canonicalMutation } from '../../src/services/composioActionPolicy.js';

const uri=process.env.GATEWAY_TEST_ACTION_MONGO_URL;
describe.skipIf(!uri)('reviewed actions with disposable Mongo replica',()=>{
  let client,db,ledger,clock=Date.now();
  const accountId=String(new ObjectId());
  const installId=randomUUID();
  const principal={accountId,installationId:installId,sessionEpoch:installId,product:'flow'};
  const secondId=randomUUID();
  const second={...principal,installationId:secondId,sessionEpoch:secondId};
  const thirdId=randomUUID();
  const third={...principal,installationId:thirdId,sessionEpoch:thirdId};
  const origin='https://review.fixture.invalid',rpId='review.fixture.invalid';
  const macKey=randomBytes(32),keyring={fixture:randomBytes(32)},keyId='fixture';
  const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const credential={id:randomBytes(32).toString('base64url'),accountId,status:'active',algorithm:-7,independentEnrollment:true,signCount:0,userHandle:randomBytes(32).toString('base64url'),publicKeyPem:keys.publicKey.export({type:'spki',format:'pem'})};
  const browserSession=Object.freeze({synthetic:true}),csrf=randomUUID();
  const provider={status:'connected',owner:'aimagic_'+accountId,sessionId:'fixture-session',toolkit:'gmail',accountId:'fixture-private',accountLabel:'owner-fixture@example.invalid',connectionRevision:'2026-12-24T00:00:00.123456Z',sessionPolicyFingerprint:'a'.repeat(64)};
  const tool='GMAIL_SEND_EMAIL';
  const metadata={slug:tool,toolkit:{slug:'gmail'},version:'v1',tags:['writeHint'],inputParameters:{type:'object',properties:{recipient_email:{type:'string'},subject:{type:'string'},body:{type:'string'},is_html:{type:'boolean'}},required:['recipient_email','subject','body'],additionalProperties:false}};
  const policy=(subject,over={})=>canonicalMutation({tool,metadata,pinnedVersion:'v1',macKey,args:{recipient_email:'fixture@example.invalid',subject,body:'Synthetic test only',...over}});
  const make=(override={})=>createComposioActionLedger({db,client,macKey,keyring,keyId,origin,rpId,now:()=>clock,...override,
    validateReviewSession:async input=>input.session===browserSession&&input.csrf===csrf&&input.accountId===accountId&&input.origin===origin});
  function assertion(challenge,flags=5){
    const raw=Buffer.from(JSON.stringify({type:'webauthn.get',challenge,origin,crossOrigin:false}));
    const data=Buffer.alloc(37); createHash('sha256').update(rpId).digest().copy(data); data[32]=flags;
    const signature=sign('sha256',Buffer.concat([data,createHash('sha256').update(raw).digest()]),keys.privateKey);
    return {id:credential.id,rawId:credential.id,type:'public-key',response:{clientDataJSON:raw.toString('base64url'),authenticatorData:data.toString('base64url'),signature:signature.toString('base64url'),userHandle:credential.userHandle}};
  }
  const prepare=(p,pol,clientActionId=randomUUID(),prov=provider)=>ledger.prepare({principal:p,provider:prov,policy:pol,clientActionId});
  const inspect=(p,actionId)=>ledger.inspectReview({principal:p,actionId,browserSession,csrf});
  async function approved(p,pol,prov=provider){
    const {actionId}=await prepare(p,pol,randomUUID(),prov);
    const review=await inspect(p,actionId);
    expect(review.args).toEqual(pol.args);expect(review.target).toBe(prov.accountLabel);
    const proof=assertion(review.challenge);
    expect(await ledger.approve({principal:p,actionId,browserSession,csrf,assertion:proof})).toMatchObject({state:'APPROVED'});
    return {actionId,proof};
  }
  const claim=(p,pol,actionId,prov=provider)=>ledger.claim({principal:p,provider:prov,policy:pol,actionId});
  beforeAll(async()=>{
    const url=new URL(uri);
    if(url.hostname!=='127.0.0.1'||!url.port||url.searchParams.get('directConnection')!=='true')throw Error('Dedicated loopback replica fixture required');
    client=await new MongoClient(uri,{serverSelectionTimeoutMS:4000}).connect();
    db=client.db('composio_action_test_'+randomUUID().replaceAll('-',''));
    await db.collection('users').insertOne({_id:new ObjectId(accountId),status:'active'});
    await db.collection('installations').insertMany([principal,second,third].map(x=>({account_id:accountId,installation_id:x.installationId,product:'flow',state:'active',revoked_at:null})));
    ledger=await make();
  });
  afterAll(async()=>{if(db?.databaseName.startsWith('composio_action_test_'))await db.dropDatabase();await client?.close();});
  it('requires independently enrolled credential before storing action',async()=>{
    await expect(prepare(principal,policy('no enrollment'))).rejects.toThrow('ACTION_REVIEW_ENROLLMENT_REQUIRED');
    expect(await db.collection('composio_actions').countDocuments()).toBe(0);
    await db.collection('composio_review_credentials').insertOne(credential);
  });
  it('denies ordinary bearer review, forged UV and changed args; encrypted payload and replay',async()=>{
    const pol=policy('review');
    const key=randomUUID(),proposal=await prepare(principal,pol,key);
    expect(await prepare(principal,pol,key)).toEqual(proposal);
    await expect(prepare(principal,policy('changed'),key)).rejects.toThrow('ACTION_BINDING_MISMATCH');
    await expect(claim(principal,pol,proposal.actionId)).rejects.toThrow();
    await expect(ledger.inspectReview({principal,actionId:proposal.actionId,browserSession:'bearer',csrf})).rejects.toThrow('ACTION_REVIEW_SESSION_REQUIRED');
    await expect(inspect(second,proposal.actionId)).rejects.toThrow();
    const stored=await db.collection('composio_actions').findOne({_id:proposal.actionId});
    expect(JSON.stringify(stored)).not.toContain(pol.args.body);expect(JSON.stringify(stored)).not.toContain(provider.accountLabel);
    const review=await inspect(principal,proposal.actionId);
    await expect(ledger.approve({principal,actionId:proposal.actionId,browserSession,csrf,assertion:assertion(review.challenge,1)})).rejects.toThrow('ACTION_REVIEW_PROOF_INVALID');
    const proof=assertion(review.challenge);
    await ledger.approve({principal,actionId:proposal.actionId,browserSession,csrf,assertion:proof});
    await expect(ledger.approve({principal,actionId:proposal.actionId,browserSession,csrf,assertion:proof})).rejects.toThrow();
    await expect(claim(principal,policy('changed'),proposal.actionId)).rejects.toThrow();
    await expect(claim(principal,pol,proposal.actionId,{...provider,connectionRevision:'2026-12-24T00:00:02.123456Z'})).rejects.toThrow();
    await expect(claim(principal,pol,proposal.actionId,{...provider,accountLabel:'different@example.invalid'})).rejects.toThrow();
    const drifted=canonicalMutation({tool,metadata:{...metadata,inputParameters:{...metadata.inputParameters,properties:{...metadata.inputParameters.properties,is_html:{type:'boolean',default:false}}}},pinnedVersion:'v1',macKey,args:pol.args});
    await expect(claim(principal,drifted,proposal.actionId)).rejects.toThrow('ACTION_BINDING_MISMATCH');
    await ledger.cancel({principal,actionId:proposal.actionId});
  });
  it('claims once across concurrent requests and devices; restart retains unknown fence',async()=>{
    const a=policy('concurrent');
    const b=policy('concurrent ',{recipient_email:' FIXTURE@example.invalid ',is_html:false});
    const first=await approved(principal,a),other=await approved(second,b);
    const all=await Promise.allSettled([claim(principal,a,first.actionId),claim(principal,a,first.actionId),claim(second,b,other.actionId)]);
    expect(all.filter(x=>x.status==='fulfilled')).toHaveLength(1);
    const dispatch=all.find(x=>x.status==='fulfilled').value;
    const dispatchOwner=dispatch.actionId===first.actionId?principal:second;
    const row=await db.collection('composio_actions').findOne({_id:dispatch.actionId});
    expect(row.state).toBe('DISPATCHING'); expect(row.envelope).toBeUndefined();
    await expect(make({macKey:randomBytes(32)})).rejects.toThrow('ACTION_KEY_MIGRATION_REQUIRED');
    ledger=await make();
    await ledger.settle({principal:dispatchOwner,actionId:dispatch.actionId,claimNonce:dispatch.claimNonce,outcome:'provider-429'});
    clock+=25*60*60*1000; await ledger.maintenance();
    const reconnected={...provider,accountId:'fixture-reconnected-private',connectionRevision:'2026-12-24T00:00:01.123456Z'};
    const next=await approved(principal,b,reconnected);
    await expect(claim(principal,b,next.actionId,reconnected)).rejects.toThrow('ACTION_PREVIOUS_OUTCOME_PENDING');
  });
  it('revoked installation cannot claim; stale abandoned dispatch remains fenced',async()=>{
    const pol=policy('revoked');
    const p=await approved(third,pol);
    await db.collection('installations').updateOne({installation_id:third.installationId},{$set:{state:'revoked',revoked_at:new Date()}});
    await expect(claim(third,pol,p.actionId)).rejects.toThrow('ACTION_PRINCIPAL_REVOKED');
    const stale=policy('ack-lost'),t=await approved(principal,stale);
    await claim(principal,stale,t.actionId);
    clock+=6*60*1000; await ledger.maintenance();
    expect(await ledger.status({principal,actionId:t.actionId})).toMatchObject({state:'UNCERTAIN'});
    const retry=await approved(second,stale);
    await expect(claim(second,stale,retry.actionId)).rejects.toThrow('ACTION_PREVIOUS_OUTCOME_PENDING');
  });
  it('only trusted broker preflight may release an unperformed claim; requires new approval',async()=>{
    const pol=policy('broker preflight'),p=await approved(principal,pol);
    const result=await claim(principal,pol,p.actionId);
    await expect(ledger.settle({principal,actionId:p.actionId,claimNonce:'forged',outcome:'broker-preflight-not-dispatched'})).rejects.toThrow('ACTION_OUTCOME_UNCONFIRMED');
    await ledger.settle({principal,actionId:p.actionId,claimNonce:result.claimNonce,outcome:'broker-preflight-not-dispatched'});
    await expect(claim(principal,pol,p.actionId)).rejects.toThrow();
    const retry=await approved(principal,pol); expect(await claim(principal,pol,retry.actionId)).toMatchObject({args:pol.args});
  });
  it('rejects forged epoch, unverified provider revision and replaced enrolled key',async()=>{
    const pol=policy('key replacement');
    await expect(prepare({...principal,sessionEpoch:'forged'},pol)).rejects.toThrow('ACTION_PRINCIPAL_REQUIRED');
    await expect(ledger.prepare({principal,provider:{...provider,connectionRevision:null},policy:pol,clientActionId:randomUUID()})).rejects.toThrow('ACTION_POLICY_UNSUPPORTED');
    await expect(ledger.prepare({principal,provider:{...provider,accountLabel:null},policy:pol,clientActionId:randomUUID()})).rejects.toThrow('ACTION_POLICY_UNSUPPORTED');
    await expect(ledger.prepare({principal,provider:{...provider,owner:'aimagic_'+String(new ObjectId())},policy:pol,clientActionId:randomUUID()})).rejects.toThrow('ACTION_POLICY_UNSUPPORTED');
    await expect(ledger.prepare({principal,provider:{...provider,connectionRevision:'fabricated'},policy:pol,clientActionId:randomUUID()})).rejects.toThrow('ACTION_POLICY_UNSUPPORTED');
    const p=await approved(principal,pol);
    const replacement=generateKeyPairSync('ec',{namedCurve:'prime256v1'}).publicKey.export({type:'spki',format:'pem'});
    await db.collection('composio_review_credentials').updateOne({id:credential.id},{$set:{publicKeyPem:replacement}});
    try {await expect(claim(principal,pol,p.actionId)).rejects.toThrow('ACTION_REVIEW_PROOF_INVALID');}
    finally {await db.collection('composio_review_credentials').updateOne({id:credential.id},{$set:{publicKeyPem:credential.publicKeyPem}});}
  });
  it('HTTPS review route enforces independent browser session, CSRF and exact claim before fake dispatch',async()=>{
    let dispatches=0, drift=false;
    const app=Fastify({trustProxy:true});
    await app.register(composioActionRoutes,{ledger,reviewOrigin:origin,rpId,
      authorizeNative:async req=>req.headers.authorization==='Bearer synthetic-native'?principal:null,
      authorizeBrowserReview:async req=>req.headers.cookie==='review=synthetic-browser'?{accountId,browserSession,csrf}:null,
      resolveActionContext:async({tool:requested,args})=>({provider:drift?{...provider,connectionRevision:'2026-12-24T00:00:02.123456Z'}:provider,policy:canonicalMutation({tool:requested,metadata,pinnedVersion:'v1',macKey,args})}),
      dispatchOnce:async({claim})=>{dispatches++;expect(claim.args.subject).toBe('route');return {verifiedCompleted:true};},
    });
    const headers={authorization:'Bearer synthetic-native'};
    const browserHeaders={host:rpId,'x-forwarded-proto':'https',cookie:'review=synthetic-browser'};
    const base='/v2/composio/actions';
    try {
      const forged=await app.inject({method:'POST',url:base+'/prepare',headers,payload:{clientActionId:randomUUID(),tool,arguments:policy('route').args,approved:true}});
      expect(forged.statusCode).toBe(422);
      const proposed=await app.inject({method:'POST',url:base+'/prepare',headers,payload:{clientActionId:randomUUID(),tool,arguments:policy('route').args}});
      expect(proposed.statusCode).toBe(200);
      const {actionId}=proposed.json(),reviewPath=base+'/review/'+actionId,executePath=base+'/'+actionId+'/execute';
      expect((await app.inject({method:'POST',url:executePath,headers})).statusCode).toBe(409);
      expect((await app.inject({method:'GET',url:reviewPath,headers:{...browserHeaders,authorization:'Bearer synthetic-native'}})).statusCode).toBe(403);
      expect((await app.inject({method:'GET',url:reviewPath,headers:{...browserHeaders,host:'wrong.invalid'}})).statusCode).toBe(403);
      expect((await app.inject({method:'GET',url:reviewPath,headers:{...browserHeaders,cookie:'wrong'}})).statusCode).toBe(403);
      const view=await app.inject({method:'GET',url:reviewPath,headers:browserHeaders});
      expect(view.statusCode).toBe(200); expect(view.body).toContain('Confirm exact action');
      expect(view.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      const review=await inspect(principal,actionId),assert=assertion(review.challenge);
      for(const h of [{...browserHeaders,origin:'https://wrong.invalid','x-review-csrf':csrf},{...browserHeaders,origin,'x-review-csrf':'wrong'}]){
        expect((await app.inject({method:'POST',url:reviewPath+'/approve',headers:h,payload:{assertion:assert}})).statusCode).toBe(403);
      }
      const confirmed=await app.inject({method:'POST',url:reviewPath+'/approve',headers:{...browserHeaders,origin,'x-review-csrf':csrf},payload:{assertion:assert}});
      expect(confirmed.json().state).toBe('APPROVED');expect(dispatches).toBe(0);
      drift=true; expect((await app.inject({method:'POST',url:executePath,headers})).statusCode).toBe(409);expect(dispatches).toBe(0);
      drift=false;
      const results=await Promise.all([app.inject({method:'POST',url:executePath,headers}),app.inject({method:'POST',url:executePath,headers})]);
      expect(results.filter(r=>r.statusCode===200)).toHaveLength(1);expect(dispatches).toBe(1);
      const status=await app.inject({method:'GET',url:base+'/'+actionId+'/status',headers});
      expect(status.json().state).toBe('SUCCEEDED');expect(status.body).not.toContain('Synthetic test only');
    }finally{await app.close();}
  });
  it('actual reviewed Composio adapter uses fresh strict identity, private profile proof and positively confirmed SDK receipt once',async()=>{
    const owner='aimagic_'+accountId,sessionId='adapter-fixture-session',account='ca_synthetic_adapter',revision='2026-12-24T00:00:00.123456Z';
    await db.collection('composio_sessions').insertOne({_id:owner,sessionId});
    let dispatches=0,authChecks=0,expireAfter=Infinity,version='v1',validLabel=true,positiveReceipt=true,providerRevision=revision,driftDuringLabel=false,driftAfterClaim=false;
    const session={sessionId,config:{user_id:owner,instant:false,multi_account:{enable:false}},toolkits:async()=>({items:[{slug:'gmail',isNoAuth:false,connection:{isActive:true,connectedAccount:{id:account,status:'ACTIVE'}}}]})};
    const sdk={use:async()=>session,connectedAccounts:{list:async()=>({items:[{id:account,toolkit:{slug:'gmail'},status:'ACTIVE',isDisabled:false,updatedAt:providerRevision,experimental:{accountType:'PRIVATE'}}],nextCursor:null})},
      tools:{getRawComposioToolBySlug:async()=>({...metadata,version}),execute:async(tool,options,requestOptions)=>{
        dispatches++;expect(tool).toBe('GMAIL_SEND_EMAIL');expect(options.userId).toBe(owner);expect(options.connectedAccountId).toBe(account);expect(options.version).toBe('v1');expect(options.allowTracing).toBe(false);expect(requestOptions.maxRetries).toBe(0);
        return positiveReceipt?{successful:true,data:{id:'fixture-message-id'}}:{successful:true,data:{unverified:'payload'}};
      }}};
    const nativeSecret='fixture-verified-native-token';
    const token=jwt.sign({typ:'gateway_access_v2',account_id:accountId,installation_id:principal.installationId,product:'flow'},nativeSecret,{audience:'gateway',expiresIn:'15m'});
    const validateIdentity=async candidate=>{
      authChecks++;
      let p;try{p=jwt.verify(candidate,nativeSecret,{audience:'gateway'});}catch{return {valid:false};}
      if(authChecks>=expireAfter)return {valid:false};
      return {valid:true,accountId:p.account_id,verifiedAccountId:p.account_id,installationId:p.installation_id,product:p.product};
    };
    const capability={ledger:{...ledger,claim:async input=>{const claimed=await ledger.claim(input);if(driftAfterClaim)providerRevision='2026-12-24T00:00:04.123456Z';return claimed;}},macKey,reviewOrigin:origin,rpId,
      authorizeBrowserReview:async req=>req.headers.cookie==='review=synthetic-browser'?{accountId,browserSession,csrf}:null,
      verifiedMailboxIdentity:async({proof})=>{if(driftDuringLabel)providerRevision='2026-12-24T00:00:03.123456Z';return {verified:validLabel,owner:proof.owner,accountId:proof.accountId,connectionRevision:proof.connectionRevision,email:'verified-adapter@example.invalid'};}};
    const app=Fastify({trustProxy:true});
    const adapter=createReviewedComposioAdapter({capability,client:sdk,dbLookup:async()=>db,validateIdentity,maintenance:async()=>false});
    await app.register(composioActionRoutes,adapter);
    const headers={authorization:'Bearer '+token};
    const bHeaders={host:rpId,'x-forwarded-proto':'https',cookie:'review=synthetic-browser',origin,'x-review-csrf':csrf};
    const base='/v2/composio/actions';
    const propose=subject=>app.inject({method:'POST',url:base+'/prepare',headers,payload:{clientActionId:randomUUID(),tool,arguments:policy(subject).args}});
    async function reviewAction(subject){
      const result=await propose(subject);expect(result.statusCode).toBe(200);
      const {actionId}=result.json();
      const view=await inspect(principal,actionId);expect(view.target).toBe('verified-adapter@example.invalid');
      expect((await app.inject({method:'POST',url:base+'/review/'+actionId+'/approve',headers:bHeaders,payload:{assertion:assertion(view.challenge)}})).json().state).toBe('APPROVED');
      return actionId;
    }
    const execute=actionId=>app.inject({method:'POST',url:base+'/'+actionId+'/execute',headers});
    try{
      validLabel=false;expect((await propose('unverified label')).statusCode).toBe(428);expect(dispatches).toBe(0);validLabel=true;
      driftDuringLabel=true;expect((await propose('revision changed during label')).statusCode).toBe(409);expect(dispatches).toBe(0);driftDuringLabel=false;providerRevision=revision;
      const action=await reviewAction('adapter success');
      version='v2';expect((await execute(action)).statusCode).toBe(409);expect(dispatches).toBe(0);version='v1';
      const results=await Promise.all([execute(action),execute(action)]);
      expect(results.filter(x=>x.statusCode===200)).toHaveLength(1);expect(dispatches).toBe(1);
      // An HTTP-success-shaped result missing positive provider resource proof
      // cannot be called success or retried after restart/new approval.
      positiveReceipt=false;const unknown=await reviewAction('missing provider receipt');
      expect((await execute(unknown)).json().state).toBe('UNCERTAIN');expect(dispatches).toBe(2);
      const retry=await reviewAction('missing provider receipt');expect((await execute(retry)).json().code).toBe('ACTION_PREVIOUS_OUTCOME_PENDING');expect(dispatches).toBe(2);
      const expires=await reviewAction('authorization expires');expireAfter=authChecks+3;
      const result=await execute(expires);expect(result.json().state).toBe('NOT_DISPATCHED');expect(dispatches).toBe(2);
      expireAfter=Infinity;expect((await execute(expires)).statusCode).toBe(409);expect(dispatches).toBe(2);
      const changed=await reviewAction('provider changed after durable claim');driftAfterClaim=true;
      expect((await execute(changed)).json().state).toBe('NOT_DISPATCHED');expect(dispatches).toBe(2);driftAfterClaim=false;providerRevision=revision;
    }finally{await app.close();}
  });
});
