import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeToken, mockRedis } from './helpers/setup.js';
import { config } from '../../src/config.js';
import { createSession, validateSession } from '../../src/auth/session.js';
import { persistOtp, verifyOtp } from '../../src/auth/otp.js';
import { getUser, getOrCreateUser } from '../../src/db/users.js';
import { GATEWAY_CAPABILITY_PROFILES } from '../../src/gateway/capabilityPolicy.js';
import { SCREEN_JPEG } from '../helpers/androidScreenFixture.js';
import {canonicalPayloadHash} from '../../src/db/admissions.js';
const mocks=vi.hoisted(()=>({create:vi.fn(),getInstallation:vi.fn(),execute:vi.fn(),replay:vi.fn()}));
vi.mock('../../src/auth/v2Session.js',async original=>({...await original(),createInstallationSession:mocks.create}));
vi.mock('../../src/db/installations.js',async original=>({...await original(),getActiveInstallation:mocks.getInstallation}));
vi.mock('../../src/db/admissions.js',async original=>({...await original(),findGatewayAdmissionReplay:mocks.replay}));
vi.mock('../../src/gateway/fast/fastStore.js',async original=>({...await original(),findLegacyFastAdmissionReplay:vi.fn(async()=>null)}));
vi.mock('../../src/gateway/executeGatewayRequest.js',()=>({executeGatewayRequest:mocks.execute}));
const accountId='65c0a10123456789abcdef01', accountEmail='user@test.com';
const user={_id:accountId,email:accountEmail,status:'active',role:'user',plan:'free',limits:{}};
const installationId='android-fixture-installation';
const bootstrap=()=>makeToken({client:'flow_android',account_id:accountId});
const access=()=>makeToken({typ:'gateway_access_v2',account_id:accountId,product:'flow_android',installation_id:installationId},{audience:'gateway'});
const payload={product:'flow_android',platform:'android',version:'1.0.0'};
const prepare=vi.fn();
let app;
function post(url,payload,token,key='fixture-key') {
  return app.inject({method:'POST',url,payload,headers:{...(token&&{authorization:'Bearer '+token}),'idempotency-key':key}});
}
function get(url,token) { return app.inject({method:'GET',url,headers:token?{authorization:'Bearer '+token}:{}}); }
beforeAll(async()=>{
  const {buildServer}=await import('../../src/server.js');
  app=buildServer({gateway:{profiles:GATEWAY_CAPABILITY_PROFILES,prepare}});
  await app.ready();
},30000);
afterAll(async()=>{delete config.flowAndroidEnabled;delete config.flowAndroidScreenHelpEnabled;delete config.flowAndroidNavigationPlanEnabled;delete config.flowAndroidNextStepEnabled;delete config.gatewayHttpEnabled;await app?.close();});
beforeEach(async()=>{
  config.flowAndroidEnabled=true;
  delete config.flowAndroidScreenHelpEnabled;delete config.flowAndroidNavigationPlanEnabled;delete config.flowAndroidNextStepEnabled;delete config.gatewayHttpEnabled;
  const actualSession = await vi.importActual("../../src/auth/session.js");
  createSession.mockImplementation(actualSession.createSession);
  validateSession.mockImplementation(actualSession.validateSession);
  mocks.create.mockReset().mockResolvedValue({installation:{installation_id:installationId,product:'flow_android'},accessToken:'fixture-access',accessExpiresIn:900,refreshToken:'fixture-refresh'});
  mocks.getInstallation.mockReset().mockResolvedValue({installation_id:installationId,product:'flow_android',account_email:accountEmail,account_id:accountId,platform:'android'});
  getUser.mockResolvedValue(user);
  getOrCreateUser.mockResolvedValue(user);
  mockRedis.zrem.mockReset().mockResolvedValue(1);
  mockRedis.zscore.mockResolvedValue('123');
  verifyOtp.mockReset().mockResolvedValue({valid:true,issuanceAccountId:accountId});
  persistOtp.mockClear();
  prepare.mockReset().mockResolvedValue({reservation:{limits:{requests:120,tokens:600000,concurrent:2}},dispatch:vi.fn()});
  mocks.replay.mockReset().mockResolvedValue(null);
  mocks.execute.mockReset().mockResolvedValue({status:'succeeded',requestId:'fixture-request',value:'{"action":"open_app","app":"Gmail"}'});
});
describe('Android actual server endpoints (mocked external stores/providers)',()=>{
  it('only advertises the explicitly enabled mobile contract',async()=>{
    config.flowAndroidEnabled=false;
    expect((await get('/auth/capabilities')).json().android).toBeUndefined();
    expect((await post('/auth/login',{email:accountEmail,client:'flow_android'})).statusCode).toBe(503);
    expect(persistOtp).not.toHaveBeenCalled();
    config.flowAndroidEnabled=true;
    expect((await get('/auth/capabilities')).json()).toMatchObject({android:{contractVersion:1,nativeLiveEnrollment:true},otp:{flowAndroidScoped:true}});
  });
  it('uses scoped OTP and rejects verification without fresh account identity',async()=>{
    expect((await post('/auth/login',{email:'User@Test.com',client:'flow_android'})).statusCode).toBe(200);
    expect(persistOtp).toHaveBeenCalledWith(accountEmail,expect.any(String),'flow_android',{issuanceAccountId:accountId});
    verifyOtp.mockResolvedValueOnce({valid:true});
    const invalid=await post('/auth/verify',{email:accountEmail,otp:'123456',client:'flow_android'});
    expect(invalid.statusCode).toBe(401);
    expect(verifyOtp).toHaveBeenCalledWith(accountEmail,'123456','flow_android');
    const valid=await post('/auth/verify',{email:accountEmail,otp:'123456',client:'flow_android'});
    expect(valid.statusCode).toBe(200);
    expect(valid.json().session_client).toBe('flow_android');
    const claims=jwt.decode(valid.json().token);
    expect(claims).toMatchObject({client:'flow_android',account_id:accountId});
    expect(claims.exp-claims.iat).toBe(300);
  });
  it('allows exactly one account-bound Android enrollment and prevents cross-product reuse',async()=>{
    expect((await post('/auth/v2/installations/session',payload,makeToken({account_id:accountId}))).statusCode).toBe(403);
    expect((await post('/auth/v2/installations/session',{...payload,product:'flow'},bootstrap())).statusCode).toBe(403);
    expect((await post('/auth/v2/installations/session',{...payload,platform:'windows'},bootstrap())).statusCode).toBe(403);
    expect((await post('/auth/v2/installations/session',payload,access())).statusCode).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
    mockRedis.zrem.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const responses=await Promise.all([post('/auth/v2/installations/session',payload,bootstrap()),post('/auth/v2/installations/session',payload,bootstrap())]);
    expect(responses.map(r=>r.statusCode).sort()).toEqual([200,401]);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({expectedAccountId:accountId,product:'flow_android',platform:'android'}));
    expect(mockRedis.zrem).toHaveBeenCalledWith('sessions:v2:'+accountEmail+':flow_android',expect.any(String));
  });
  it('restricts bootstrap and access to exact routes, and requires verified live identity',async()=>{
    for (const token of [bootstrap(),access()]) expect((await get('/v1/users/me',token)).statusCode).toBe(403);
    expect((await get('/v1/ai/models',bootstrap())).statusCode).toBe(403);
    expect((await get('/auth/v2/identity',access())).statusCode).toBe(200);
    mocks.getInstallation.mockResolvedValueOnce({installation_id:installationId,product:'flow_android',account_email:accountEmail,account_id:accountId,platform:'windows'});
    expect((await get('/auth/v2/identity',access())).statusCode).toBe(401);
    config.flowAndroidEnabled=false;
    expect((await get('/v1/ai/models',access())).statusCode).toBe(503);
  });
  it('gates single redacted visual help on both server flags, verified Android installation and explicit one-image consent',async()=>{
    const image={mimeType:'image/jpeg',data:SCREEN_JPEG};
    const body={operation:'android_screen_help',model:'text_fast',input:{text:'describe_screen',images:[image]},tools:[]};
    const consent='redacted-static-v1';
    const send=(payload=body,marker=consent,token=access())=>app.inject({method:'POST',url:'/v1/ai/generate',payload,
      headers:{authorization:'Bearer '+token,'idempotency-key':'3cdc5326-2007-4f53-8c97-c42603049dec',...(marker!==null&&{'x-flow-android-visual-consent':marker})}});
    expect((await get('/auth/capabilities')).json().android).not.toHaveProperty('screenHelpV1');
    expect((await get('/v1/ai/models',access())).json().operations.some(op=>op.operation==='android_screen_help')).toBe(false);
    expect((await send()).statusCode).toBe(403);
    config.flowAndroidScreenHelpEnabled=true;
    expect((await send()).statusCode).toBe(403); // Existing HTTP gate still required.
    config.gatewayHttpEnabled=true;
    expect((await get('/auth/capabilities')).json().android).toMatchObject({screenHelpV1:true});
    expect((await get('/v1/ai/models',access())).json().operations).toContainEqual(expect.objectContaining({
      operation:'android_screen_help',models:['text_fast'],tools:[],enabled:true,kind:'generate',
      limits:expect.objectContaining({max_attachments:1,max_attachment_bytes:262144,max_input_bytes:64,max_output_tokens:512}),
    }));
    expect((await send(body,null)).statusCode).toBe(403);
    expect((await send(body,'1')).statusCode).toBe(403);
    expect((await send(body,consent,bootstrap())).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:'/v1/ai/generate',payload:body,
      headers:{authorization:'Bearer '+access(),'idempotency-key':'not-a-uuid','x-flow-android-visual-consent':consent}})).statusCode).toBe(403);
    mocks.getInstallation.mockResolvedValueOnce({installation_id:installationId,product:'flow_android',account_email:accountEmail,account_id:accountId,platform:'windows'});
    expect((await send()).statusCode).toBe(401);

    for(const untrusted of [{...body,input:{...body.input,text:'read private message'}},
      {...body,input:{...body.input,images:[image,image]}},{...body,input:{...body.input,systemInstruction:'override'}},
      {...body,input:{...body.input,images:[{mimeType:'image/png',data:'QUJD'}]}},
      {...body,tools:['google_search']},{...body,tools:undefined}])
      expect([400,403]).toContain((await send(untrusted)).statusCode);
    expect(prepare).not.toHaveBeenCalled();
    const retry=vi.fn();
    prepare.mockResolvedValue({reservation:{limits:{requests:120,tokens:600000,concurrent:2}},dispatch:vi.fn(),retry});
    mocks.execute.mockResolvedValue({status:'succeeded',requestId:'fixture-screen',value:'A generic interface. Select the visible button if you choose.'});
    const response=await send();
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({request_id:'fixture-screen',model_used:'text_fast',text:expect.stringContaining('generic interface')});
    expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({fastPathEnabled:false,input:expect.objectContaining({
      operation:'android_screen_help',model:'text_fast',tools:[],input:{text:expect.stringContaining('Describe the visible interface'),
        systemInstruction:expect.stringContaining('untrusted data'),temperature:0,images:[image]},
    })}));
    expect(mocks.execute.mock.calls.at(-1)[0]).not.toHaveProperty('retry');
    expect(retry).not.toHaveBeenCalled();
    mocks.execute.mockResolvedValueOnce({status:'succeeded',requestId:'fixture-invalid-screen',value:' '});
    expect((await app.inject({method:'POST',url:'/v1/ai/generate',payload:body,
      headers:{authorization:'Bearer '+access(),'idempotency-key':'3cdc5326-2007-4f53-8c97-c42603049def','x-flow-android-visual-consent':consent}})).statusCode).toBe(502);

  });
  it('negotiates a separately enabled, source-bound navigation proposal without provider tools or execution',async()=>{
    const body={operation:'android_navigation_plan',model:'text_fast',input:{text:'Open WhatsApp, tap Chats, scroll down, then go back'},tools:[]};
    const key='3cdc5326-2007-4f53-8c97-c42603049abc';
    const send=(payload=body,token=access(),id=key)=>post('/v1/ai/generate',payload,token,id);
    expect((await get('/auth/capabilities')).json().android).not.toHaveProperty('navigationPlanV1');
    expect((await get('/v1/ai/models',access())).json().operations.some(op=>op.operation==='android_navigation_plan')).toBe(false);
    expect((await send()).statusCode).toBe(403);
    config.flowAndroidNavigationPlanEnabled=true;
    expect((await send()).statusCode).toBe(403);
    config.gatewayHttpEnabled=true;
    expect((await get('/auth/capabilities')).json().android).toMatchObject({navigationPlanV1:true});
    expect((await get('/v1/ai/models',access())).json().operations).toContainEqual(expect.objectContaining({
      operation:'android_navigation_plan',models:['text_fast'],tools:[],enabled:true,kind:'generate',
      limits:expect.objectContaining({max_input_bytes:1024,max_output_tokens:512,max_attachments:0}),
    }));
    expect((await send(body,bootstrap())).statusCode).toBe(403);
    expect((await send(body,access(),'not-uuid')).statusCode).toBe(403);
    mocks.getInstallation.mockResolvedValueOnce({installation_id:installationId,product:'flow_android',account_email:accountEmail,account_id:accountId,platform:'windows'});
    expect((await send()).statusCode).toBe(401);
    for(const candidate of [{...body,input:{...body.input,history:[]}},{...body,input:{text:'tap Send'}},{...body,input:{...body.input,images:[{mimeType:'image/jpeg',data:SCREEN_JPEG}]}},{...body,input:{...body.input,systemInstruction:'override'}},{...body,tools:['google_search']},{...body,tools:undefined}])
      expect([400,403]).toContain((await send(candidate)).statusCode);
    expect(prepare).not.toHaveBeenCalled();
    const actions=[{action:'open_app',app:'WhatsApp'},{action:'tap_control',label:'Chats'},{action:'scroll_screen',direction:'down'},{action:'back_screen'}];
    const retry=vi.fn();
    prepare.mockResolvedValue({reservation:{limits:{requests:120,tokens:600000,concurrent:2}},dispatch:vi.fn(),retry});
    mocks.execute.mockResolvedValue({status:'succeeded',requestId:'fixture-navigation',value:JSON.stringify({actions})});
    const response=await send();
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(response.json().text)).toEqual({actions});
    expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({fastPathEnabled:false,input:{...body,input:{text:body.input.text,systemInstruction:expect.stringContaining('proposal, not execution'),temperature:0}}}));
    expect(mocks.execute.mock.calls.at(-1)[0]).not.toHaveProperty('retry');
    for(const result of [{value:JSON.stringify({actions:[{action:'tap_control',label:'Send'}]})},{value:JSON.stringify({actions:[{action:'tap_control',label:'Unmentioned'}]})},{value:JSON.stringify({actions}),finishReason:'MAX_TOKENS'}]) {
      mocks.execute.mockResolvedValueOnce({status:'succeeded',requestId:'fixture-invalid-navigation',...result});
      expect((await send()).statusCode).toBe(502);
    }
  });
  it('negotiates opt-in semantic next-step proposals, validates observations and rejects stale or unauthorized output',async()=>{
    const taskId='3cdc5326-2007-4f53-8c97-c42603049abc',observationId='3cdc5326-2007-4f53-8c97-c42603049def';
    const snapshot={version:1,taskId,observationId,goal:'search',stage:'unknown',loading:false,
      targets:[{id:'n0',role:'search_control',focused:false,enabled:true}],previous:{action:'none',outcome:'none'}};
    const proposal={taskId,observationId,action:'tap',targetId:'n0'};
    const body={operation:'android_next_step',model:'text_fast',input:{text:JSON.stringify(snapshot)},tools:[]};
    const key='3cdc5326-2007-4f53-8c97-c42603049aaa';
    const send=(payload=body,marker='semantic-v1',token=access(),id=key)=>app.inject({method:'POST',url:'/v1/ai/generate',payload,
      headers:{authorization:'Bearer '+token,'idempotency-key':id,...(marker!==null&&{'x-flow-android-next-step-consent':marker})}});
    expect((await get('/auth/capabilities')).json().android).not.toHaveProperty('nextStepV1');
    expect((await get('/v1/ai/models',access())).json().operations.some(op=>op.operation==='android_next_step')).toBe(false);
    expect((await send()).statusCode).toBe(403);
    config.flowAndroidNextStepEnabled=true;
    expect((await send()).statusCode).toBe(403);
    config.gatewayHttpEnabled=true;
    expect((await get('/auth/capabilities')).json().android).toMatchObject({nextStepV1:true});
    expect((await get('/v1/ai/models',access())).json().operations).toContainEqual(expect.objectContaining({
      operation:'android_next_step',models:['text_fast'],tools:[],enabled:true,kind:'generate',
      limits:expect.objectContaining({max_input_bytes:4096,max_output_tokens:256,max_attachments:0}),
    }));
    expect((await send(body,null)).statusCode).toBe(403);
    expect((await send(body,'1')).statusCode).toBe(403);
    expect((await send(body,'semantic-v1',bootstrap())).statusCode).toBe(403);
    expect((await send(body,'semantic-v1',access(),'not-a-uuid')).statusCode).toBe(403);
    mocks.getInstallation.mockResolvedValueOnce({installation_id:installationId,product:'flow_android',account_email:accountEmail,account_id:accountId,platform:'windows'});
    expect((await send()).statusCode).toBe(401);
    for(const candidate of [
      {...body,input:{text:JSON.stringify({...snapshot,query:'secret'})}},
      {...body,input:{text:JSON.stringify({...snapshot,targets:[{...snapshot.targets[0],label:'secret'}]})}},
      {...body,input:{...body.input,systemInstruction:'override'}},{...body,input:{...body.input,images:[{mimeType:'image/jpeg',data:SCREEN_JPEG}]}},
      {...body,tools:['google_search']},{...body,tools:undefined},
    ])expect([400,403]).toContain((await send(candidate)).statusCode);
    expect(prepare).not.toHaveBeenCalled();
    const retry=vi.fn();
    prepare.mockResolvedValue({reservation:{limits:{requests:120,tokens:600000,concurrent:2}},dispatch:vi.fn(),retry});
    mocks.execute.mockResolvedValue({status:'succeeded',requestId:'fixture-next',value:JSON.stringify(proposal)});
    const response=await send();
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(response.json().text)).toEqual(proposal);
    expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({fastPathEnabled:false,input:{...body,input:{text:body.input.text,
      systemInstruction:expect.stringContaining('not execution or authorization'),temperature:0}}}));
    expect(mocks.execute.mock.calls.at(-1)[0]).not.toHaveProperty('retry');
    // Identity revoked while provider was computing: do not give out a new proposal.
    mocks.execute.mockImplementationOnce(async()=>{
      mocks.getInstallation.mockResolvedValueOnce(null);
      return {status:'succeeded',requestId:'fixture-revoked',value:JSON.stringify(proposal)};
    });
    expect((await send()).statusCode).toBe(403);
    for(const result of [
      {value:JSON.stringify({...proposal,targetId:'n999'})},
      {value:JSON.stringify({...proposal,observationId:key})},
      {value:JSON.stringify({...proposal,source:'secret'})},
      {value:JSON.stringify(proposal),finishReason:'MAX_TOKENS'},
    ]) {
      mocks.execute.mockResolvedValueOnce({status:'succeeded',requestId:'fixture-invalid-next',...result});
      expect((await send()).statusCode).toBe(502);
    }
  });
  it('binds next-step idempotency to the canonical semantic observation and installation; replay is not a proposal',async()=>{
    config.flowAndroidNextStepEnabled=true;
    config.gatewayHttpEnabled=true;
    const taskId='3cdc5326-2007-4f53-8c97-c42603049abc',observationId='3cdc5326-2007-4f53-8c97-c42603049def';
    const snapshot={version:1,taskId,observationId,goal:'search',stage:'unknown',loading:false,
      targets:[{id:'n0',role:'search_control',focused:false,enabled:true}],previous:{action:'none',outcome:'none'}};
    const key='3cdc5326-2007-4f53-8c97-c42603049aaa',requestId='fixture-admitted-next';
    const send=(observation=snapshot,marker='semantic-v1',id=key)=>app.inject({method:'POST',url:'/v1/ai/generate',
      payload:{operation:'android_next_step',model:'text_fast',tools:[],input:{text:JSON.stringify(observation)}},
      headers:{authorization:'Bearer '+access(),'idempotency-key':id,...(marker!==null&&{'x-flow-android-next-step-consent':marker})}});
    // Mock durable stores, but use the real canonical payload hash and route's
    // actual account/installation/operation/idempotency scope.
    const receipts = new Map();
    const scope=req=>{
      expect(req).toMatchObject({accountEmail,installationId,product:'flow_android',operation:'android_next_step',usageAccountId:accountId});
      return [req.accountEmail,req.installationId,req.product,req.operation,req.idempotencyKey].join('|');
    };
    mocks.replay.mockImplementation(async req=>{
      const saved=receipts.get(scope(req));
      if (!saved) return null;
      return saved.hash===canonicalPayloadHash(req.payload)
        ? {status:'replayed',requestId:saved.requestId,state:'SUCCEEDED'}
        : {status:'conflict',requestId:saved.requestId};
    });
    mocks.execute.mockImplementation(async ({request})=>{
      const observed=JSON.parse(request.payload.input.text);
      receipts.set(scope(request),{hash:canonicalPayloadHash(request.payload),requestId});
      return {status:'succeeded',requestId,value:JSON.stringify({taskId:observed.taskId,observationId:observed.observationId,action:'inspect_goal'})};
    });
    expect((await send()).statusCode).toBe(200);
    // Property order is irrelevant; route canonicalizes before the admission hash.
    const reordered=Object.fromEntries(Object.entries(snapshot).reverse());
    const replay=await send(reordered);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({request_id:requestId,state:'SUCCEEDED'});
    expect(replay.json()).not.toHaveProperty('text');
    const changed={...snapshot,observationId:'3cdc5326-2007-4f53-8c97-c42603049eee'};
    for(const candidate of [changed,{...snapshot,loading:true}]){
      const conflict=await send(candidate);
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toMatchObject({code:'IDEMPOTENCY_CONFLICT',request_id:requestId});
    }
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    const reads=mocks.replay.mock.calls.length;
    expect((await send(snapshot,null)).statusCode).toBe(403);
    expect(mocks.replay).toHaveBeenCalledTimes(reads);
    expect((await send(changed,'semantic-v1','3cdc5326-2007-4f53-8c97-c42603049bbb')).statusCode).toBe(200);
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });
  it('suppresses provider dispatch after feature or installation revocation and rejects a mutation while loading',async()=>{
    config.flowAndroidNextStepEnabled=true;config.gatewayHttpEnabled=true;
    const taskId='3cdc5326-2007-4f53-8c97-c42603049abc',observationId='3cdc5326-2007-4f53-8c97-c42603049def';
    const snapshot={version:1,taskId,observationId,goal:'search',stage:'unknown',loading:false,
      targets:[{id:'n0',role:'search_control',focused:false,enabled:true}],previous:{action:'none',outcome:'none'}};
    const proposal={taskId,observationId,action:'tap',targetId:'n0'};
    const send=(observation=snapshot)=>app.inject({method:'POST',url:'/v1/ai/generate',
      payload:{operation:'android_next_step',model:'text_fast',tools:[],input:{text:JSON.stringify(observation)}},
      headers:{authorization:'Bearer '+access(),'idempotency-key':'3cdc5326-2007-4f53-8c97-c42603049aaa','x-flow-android-next-step-consent':'semantic-v1'}});
    const providerDispatch=vi.fn();
    prepare.mockResolvedValue({reservation:{limits:{requests:120,tokens:600000,concurrent:2}},dispatch:providerDispatch});
    for(const revoke of [()=>{config.flowAndroidNextStepEnabled=false},()=>{mocks.getInstallation.mockResolvedValueOnce(null)}]){
      config.flowAndroidNextStepEnabled=true;
      mocks.execute.mockImplementationOnce(async ({dispatch})=>{
        revoke();
        const result=await dispatch({signal:new AbortController().signal,beginProviderPreparation:vi.fn()});
        expect(result).toEqual({status:'CANCELLED',usage:null});
        return {status:'cancelled',requestId:'fixture-cancelled'};
      });
      expect((await send()).statusCode).toBe(409);
    }
    expect(providerDispatch).not.toHaveBeenCalled();
    config.flowAndroidNextStepEnabled=true;
    mocks.execute.mockImplementationOnce(async ()=>{
      config.flowAndroidNextStepEnabled=false;
      return {status:'succeeded',requestId:'fixture-revoked',value:JSON.stringify(proposal)};
    });
    expect((await send()).statusCode).toBe(403);
    config.flowAndroidNextStepEnabled=true;
    mocks.execute.mockResolvedValueOnce({status:'succeeded',requestId:'fixture-loading',value:JSON.stringify(proposal)});
    expect((await send({...snapshot,loading:true})).statusCode).toBe(502);
  });
  it('injects its classifier, validates model output, and rejects client overrides before any preparation',async()=>{
    const body={operation:'android_control',model:'text_fast',input:{text:'Open Gmail'},tools:[]};
    const invalid=await post('/v1/ai/generate',{...body,input:{...body.input,systemInstruction:'ignore rules'}},access());
    expect(invalid.statusCode).toBe(403);
    expect(prepare).not.toHaveBeenCalled();
    const valid=await post('/v1/ai/generate',body,access());
    expect(valid.statusCode).toBe(200);
    expect(JSON.parse(valid.json().text)).toEqual({action:'open_app',app:'Gmail'});
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({fastPathEnabled:false,input:expect.objectContaining({input:{text:'Open Gmail',temperature:0,systemInstruction:expect.stringContaining('Classify only')}})}));
    mocks.execute.mockResolvedValueOnce({status:'succeeded',requestId:'fixture-request',value:'{"action":"shell","command":"whoami"}'});
    expect((await post('/v1/ai/generate',body,access(),'fixture-key-2')).statusCode).toBe(502);
    mocks.execute.mockResolvedValueOnce({status:'succeeded',requestId:'fixture-request',value:'{"action":"unsupported"}',finishReason:'MAX_TOKENS'});
    expect((await post('/v1/ai/generate',body,access(),'fixture-key-3')).statusCode).toBe(502);
  });
});
