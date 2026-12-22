import { describe,it,expect,vi,beforeEach } from 'vitest';
import Fastify from 'fastify';
const state=vi.hoisted(()=>({
 redis:{hmget:vi.fn(),eval:vi.fn()},commit:vi.fn(),read:vi.fn(),init:vi.fn(),
}));
vi.mock('../../src/redis/client.js',()=>({getRedis:()=>state.redis}));
vi.mock('../../src/db/config.js',()=>({commitSystemConfigDelta:state.commit,getPersistentConfig:state.read,initializeSystemConfig:state.init}));
import { config } from '../../src/config.js';
import { getSystemConfigCached,setSystemConfig,setDecisionRoutingSetting,loadSystemConfigFromDb,clearSystemConfigCache,DECISION_ROUTING_SETTING } from '../../src/redis/systemConfig.js';
import { createDecisionRoutingControl } from '../../src/gateway/decisionRoutingControl.js';
import { modelsRoutes } from '../../src/routes/models.js';

const field=DECISION_ROUTING_SETTING;
let rev=10,val=null;
const control=createDecisionRoutingControl({deploymentAllowed:()=>true});
async function resetProjection(){
  state.redis.eval.mockResolvedValue(1);
  state.read.mockResolvedValue({_id:'system',revision:rev,...(val===null?{}:{[field]:val})});
  await loadSystemConfigFromDb();
  state.redis.hmget.mockImplementation(async()=>[String(rev),val]);
  clearSystemConfigCache();
}
describe('revisioned Decision runtime control',()=>{
 beforeEach(async()=>{vi.clearAllMocks();rev+=10;val=null;await resetProjection();});
 it('absent override with confirmed projection defaults on, env kill cannot be widened',async()=>{
   expect(await control.getDecisionRoutingControl()).toEqual({configuredEnabled:true,enabled:true,deploymentAllowed:true,defaultEnabled:true,available:true});
   const deploymentOff=createDecisionRoutingControl({deploymentAllowed:()=>false,write:vi.fn()});
   expect(await deploymentOff.isDecisionRoutingEnabled()).toBe(false);
   expect(await deploymentOff.getDecisionRoutingControl()).toMatchObject({configuredEnabled:true,enabled:false,deploymentAllowed:false});
   await expect(deploymentOff.setDecisionRoutingControl(true)).rejects.toMatchObject({statusCode:409,code:'DECISION_DEPLOYMENT_DISABLED'});
 });
 it('missing revision, invalid setting, Redis failure and expired cached value all fail closed',async()=>{
   expect(await control.isDecisionRoutingEnabled()).toBe(true);
   const clock=vi.spyOn(Date,'now');
   try{
     clock.mockReturnValue(Date.now()+2001);
     state.redis.hmget.mockResolvedValueOnce([null,null]);
     expect(await control.getDecisionRoutingControl()).toMatchObject({configuredEnabled:null,enabled:false,available:false});
     state.redis.hmget.mockResolvedValueOnce([String(rev),'garbage']);
     expect(await control.isDecisionRoutingEnabled()).toBe(false);
     state.redis.hmget.mockRejectedValueOnce(new Error('Redis unavailable'));
     expect(await control.isDecisionRoutingEnabled()).toBe(false);
   }finally{clock.mockRestore();}
 });
 it('bounded Redis timeout does not cache late results or wait for a stalled shared connection',async()=>{
   vi.useFakeTimers();
   try{
     let release;
     state.redis.hmget.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
     const result=control.isDecisionRoutingEnabled();
     await vi.advanceTimersByTimeAsync(301);
     expect(await result).toBe(false);
     release([String(rev),'1']); await Promise.resolve();
     state.redis.hmget.mockResolvedValueOnce([String(rev),'0']);
     expect(await control.isDecisionRoutingEnabled()).toBe(false);
   }finally{vi.useRealTimers();}
 });
 it('owner control saves durable revision before publication and fences concurrent/failed projection',async()=>{
   expect(await control.isDecisionRoutingEnabled()).toBe(true);
   let commit;
   state.commit.mockImplementationOnce(()=>new Promise(resolve=>{commit=resolve;}));
   state.redis.eval.mockRejectedValueOnce(new Error('Redis projection failed'));
   const pending=setDecisionRoutingSetting(false);
   expect(await control.isDecisionRoutingEnabled()).toBe(false); // no old cached on during change
   const saved={_id:'system',revision:++rev,[field]:'0'};
   commit(saved);
   await expect(pending).rejects.toMatchObject({code:'SYSTEM_CONFIG_PUBLISH_PENDING'});
   state.redis.hmget.mockResolvedValueOnce([String(rev-1),'1']);
   expect(await control.isDecisionRoutingEnabled()).toBe(false);
   val='0';await resetProjection();
   expect(await control.getDecisionRoutingControl()).toMatchObject({configuredEnabled:false,enabled:false,available:true});
   expect(state.commit).toHaveBeenCalledWith({[field]:'0'});
   expect(state.redis.eval).toHaveBeenCalledWith(expect.any(String),2,'system:config','{system:config}:staging',String(rev),field,'0');
 });
 it('ambiguous durable write fails closed until canonical reconciliation, generic writes blocked',async()=>{
   await expect(setSystemConfig({[field]:'1'})).rejects.toMatchObject({code:'DECISION_CONTROL_ONLY',statusCode:403});
   state.commit.mockRejectedValueOnce(new Error('lost Mongo acknowledgement'));
   await expect(setDecisionRoutingSetting(false)).rejects.toMatchObject({code:'SYSTEM_CONFIG_SAVE_UNCONFIRMED'});
   expect(await control.getDecisionRoutingControl()).toMatchObject({configuredEnabled:null,enabled:false,available:false});
   rev++;val='0';await resetProjection();
   expect(await control.getDecisionRoutingControl()).toMatchObject({configuredEnabled:false,enabled:false,available:true});
 });
});
describe('owner Decision status route',()=>{
 it('strict boolean and owner guard, effective state reflects successful save and deployment kill',async()=>{
   let allowed=true,value='1',available=true;
   const write=vi.fn(async enabled=>{value=enabled?'1':'0';});
   const c=createDecisionRoutingControl({deploymentAllowed:()=>allowed,read:async()=>{if(!available)throw Error('fixture Redis error');return value;},write});
   const app=Fastify();
   app.addHook('onRequest',async req=>{req.user={role:req.headers.role,impersonated:req.headers.impersonated==='yes',supportSession:req.headers.support==='yes'};});
   await app.register(modelsRoutes,{decisionSet:c.setDecisionRoutingControl,decisionStatus:async()=>{const t=await c.getDecisionRoutingControl();return {gatewayHttpEnabled:true,routingEnabled:t.enabled,configuredEnabled:t.configuredEnabled,deploymentAllowed:t.deploymentAllowed,defaultEnabled:t.defaultEnabled,settingAvailable:t.available,shadowEnabled:false,counters:{throttled:1,coldBaseline:2,secret:'hidden'}};}});
   const url='/v1/models/gateway-routing/decision-status',owner={role:'owner'};
   try{
     for(const headers of [{role:'user'},{role:'admin'},{role:'owner',impersonated:'yes'},{role:'owner',support:'yes'}])for(const method of ['GET','PATCH'])
       expect((await app.inject({url,method,headers,...(method==='PATCH'&&{payload:{enabled:false}})})).statusCode).toBe(403);
     for(const payload of [{enabled:'false'},{enabled:1},{enabled:false,extra:true},{},null]){
       const response=await app.inject({url,method:'PATCH',headers:owner,...(payload!==null&&{payload})});
       expect(response.statusCode).toBe(400);
     }
     expect(write).not.toHaveBeenCalled();
     const before=(await app.inject({url,headers:owner})).json();
     expect(before).toMatchObject({routing_enabled:true,configured_enabled:true,deployment_allowed:true,default_enabled:true,setting_available:true,effective_mode:'active_advisory',counters:{throttled:1,coldBaseline:2}});
     expect(before.counters.secret).toBeUndefined();
     const off=await app.inject({url,method:'PATCH',headers:owner,payload:{enabled:false}});
     expect(off.statusCode).toBe(200);expect(off.headers['cache-control']).toBe('no-store');
     expect(off.json()).toEqual((await app.inject({url,headers:owner})).json());
     expect(off.json()).toMatchObject({routing_enabled:false,configured_enabled:false,effective_mode:'deterministic'});
     allowed=false;
     const blocked=await app.inject({url,method:'PATCH',headers:owner,payload:{enabled:true}});
     expect(blocked.statusCode).toBe(409);expect(blocked.json().code).toBe('DECISION_DEPLOYMENT_DISABLED');expect(write).toHaveBeenCalledTimes(1);
     available=false;
     expect((await app.inject({url,headers:owner})).json()).toMatchObject({routing_enabled:false,configured_enabled:null,deployment_allowed:false,setting_available:false});
   }finally{await app.close();}
 });
});

it('reports saved owner intent distinctly from effective advisory availability with no isolated key',async()=>{
  rev+=10;val=null;await resetProjection();
  const original=config.gatewayHttpEnabled;config.gatewayHttpEnabled=true;
  vi.stubEnv('GATEWAY_DECISION_ACTIVE_GEMINI_KEY','');
  const app=Fastify();app.addHook('onRequest',async req=>{req.user={role:'owner'};});
  await app.register(modelsRoutes);
  try{
    const url='/v1/models/gateway-routing/decision-status';
    const missing=(await app.inject(url)).json();
    expect(missing).toMatchObject({configured_enabled:true,routing_enabled:false,decision_transport_available:false});
    vi.stubEnv('GATEWAY_DECISION_ACTIVE_GEMINI_KEY','isolated-fixture-only');
    const configured=(await app.inject(url));
    expect(configured.json()).toMatchObject({configured_enabled:true,routing_enabled:true,decision_transport_available:true,effective_mode:'active_advisory'});
    expect(configured.body).not.toContain('isolated-fixture-only');
  }finally{await app.close();vi.unstubAllEnvs();config.gatewayHttpEnabled=original;}
});
