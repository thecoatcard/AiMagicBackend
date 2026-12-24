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
  const provider={status:'connected',owner:'fixture-owner',sessionId:'fixture-session',toolkit:'gmail',accountId:'fixture-private',accountLabel:'owner-fixture@example.invalid',connectionRevision:'revision-1',sessionPolicyFingerprint:'fixture-fingerprint'};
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
    await expect(claim(principal,pol,proposal.actionId,{...provider,connectionRevision:'changed'})).rejects.toThrow();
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
    const reconnected={...provider,accountId:'fixture-reconnected-private',connectionRevision:'revision-2'};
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
      resolveActionContext:async({tool:requested,args})=>({provider:drift?{...provider,connectionRevision:'changed'}:provider,policy:canonicalMutation({tool:requested,metadata,pinnedVersion:'v1',macKey,args})}),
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
});
