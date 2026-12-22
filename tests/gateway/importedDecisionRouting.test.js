import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GATEWAY_CAPABILITY_PROFILES as profiles } from '../../src/gateway/capabilityPolicy.js';
import { createGatewayWiring } from '../../src/gateway/gatewayWiring.js';
import { catalogEntry } from '../../src/services/geminiCatalog.js';
import { createRoutingStore } from '../../src/gateway/modelRouting.js';
import { resolveAdminTextRouting } from '../../src/gateway/adminTextModel.js';
import { markModelFailed, resetProviderHealth } from '../../src/gateway/providerHealth.js';
import { rememberRejectedModel, clearRejectedModels } from '../../src/gateway/textModelSelection.js';
import { getActiveCredentialMaterial } from '../../src/db/credentials.js';
import { generateContent } from '../../src/services/gemini.js';

vi.mock('../../src/db/credentials.js',async original=>({...await original(), getActiveCredentialMaterial:vi.fn()}));
vi.mock('../../src/services/gemini.js',async original=>({...await original(),generateContent:vi.fn()}));

const credentialId='dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const alternate='9cb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const signal=new AbortController().signal;
const primary='gemini-3.5-flash-lite';
const imported='gemini-3.1-pro';
const context=(operation='flow_cleanup')=>({user:{product:'flow',email:'fixture@test.com'},profile:profiles.flow[operation],
  input:{operation,model:'text_fast',input:{text:'fixture'},tools:[]},signal});
const dispatch=(prepared)=>prepared.dispatch({credentialId:prepared.credentialId,signal});
const generated=()=>vi.mocked(generateContent).mock.calls.map(call=>call[1]);
const make=(options={})=>createGatewayWiring({selectCredential:async ({excludeIds=[]})=>!excludeIds.includes(credentialId)?credentialId:alternate,
  getOwnerTextRouting:async()=>({assigned:null,imported:[imported]}), resolveTextRouting:async()=>({fallbacks:[primary],disabled:[],confirmed:true}),
  decisionRanker:{rank:(_route,models)=>models},isDecisionEnabled:async()=>true,...options});

beforeEach(()=>{
  resetProviderHealth(); clearRejectedModels();
  vi.mocked(getActiveCredentialMaterial).mockResolvedValue('fixture');
  vi.mocked(generateContent).mockReset().mockResolvedValue({status:200,data:{
    candidates:[{finishReason:'STOP',content:{parts:[{text:'ok'}]}}] }});
});

describe('owner-approved Decision import pool',()=>{
  it('uses only stored exact-kind compatible text imports, not display-only, Live, embed or image models',async()=>{
    const importedRows=[
      {id:imported,kinds:['generate','stream']},
      {id:'gemini-2.5-flash',kinds:['generate']},
      {id:'gemini-decision-2',kinds:['generate','stream']},
      {id:'gemini-3.1-flash-tts-preview',kinds:['generate','speak']},
      {id:'gemini-embedding-2',kinds:['generate','embed']},
      {id:'gemini-3-flash-live-preview',kinds:['stream','live_voice']},
      {id:'gemini-2.5-flash-image',kinds:['generate']},
      {id:'gemini-nano-banana-2',kinds:['generate']},
    ];
    const doc={imported:Object.fromEntries(importedRows.map((item,i)=>[i,item])),assignments:{'flow/flow_cleanup':imported}};
    const store=createRoutingStore({collection:async()=>({findOne:async()=>doc})});
    expect(await store.getTextRouting('flow','flow_cleanup','generate')).toEqual({assigned:imported,imported:['gemini-2.5-flash',imported]});
    expect(await store.getTextRouting('flow','flow_chat','stream')).toEqual({assigned:null,imported:[imported]});
    expect(await store.getTextRouting('flow','flow_speak','speak')).toEqual({assigned:null,imported:[]});
    expect(store.getApiTextRouting('api','api_chat','stream').imported).toEqual([imported]);
  });

  it('does not expand on unconfirmed disabled snapshot, and preserves deterministic fallback',async()=>{
    const noConfig=await resolveAdminTextRouting(primary,{ getSnapshot: async()=>{throw new Error('fixture');} });
    expect(noConfig).toEqual({fallbacks:[primary],disabled:[],confirmed:false});
    const rank=vi.fn((_route,models)=>[...models].reverse());
    const wiring=make({resolveTextRouting:async()=>noConfig,decisionRanker:{rank}});
    const prepared=await wiring.prepare(context());
    await dispatch(prepared);
    expect(generated()).toEqual([primary]);
    expect(rank).not.toHaveBeenCalled();
    expect(await prepared.retry({providerStatus:404,credentialId})).toBeNull();
  });

  it('excludes a disabled import, returning only the confirmed active fallback',async()=>{
    const snapshot=await resolveAdminTextRouting(primary,{getSnapshot:async()=>({active:[primary,imported],disabled:[imported]})});
    expect(snapshot).toEqual({fallbacks:[primary],disabled:[imported],confirmed:true});
    const wiring=make({resolveTextRouting:async()=>snapshot,getOwnerTextRouting:async()=>({assigned:imported,imported:[imported]})});
    const prepared=await wiring.prepare(context());
    await dispatch(prepared);
    expect(generated()).toEqual([primary]);
    expect(await prepared.retry({providerStatus:404,credentialId})).toBeNull();
  });

  it('keeps optional provider-advertised limits and avoids an imported model with known insufficient context',async()=>{
    const known=catalogEntry({name:'models/'+imported,supportedGenerationMethods:['generateContent'],inputTokenLimit:1,outputTokenLimit:20});
    expect(known).toMatchObject({input_token_limit:1,output_token_limit:20});
    const store=createRoutingStore({collection:async()=>({findOne:async()=>({imported:{x:known}})})});
    const owner=await store.getTextRouting('flow','flow_cleanup','generate');
    expect(owner.importedLimits[imported]).toEqual({input:1,output:20});
    const wiring=make({getOwnerTextRouting:async()=>owner,decisionRanker:{rank:(_route,models)=>models.reverse()}});
    const prepared=await wiring.prepare(context());
    await dispatch(prepared);
    expect(generated()).toEqual([primary]);
    expect(await prepared.retry({providerStatus:404,credentialId})).toBeNull();
  });

  it('uses fallback first on cold/missing rank and actual approved imported recovery next',async()=>{
    const wiring=make();
    const prepared=await wiring.prepare(context());
    await dispatch(prepared);
    const retry=await prepared.retry({providerStatus:404,credentialId});
    expect(retry).toBeTruthy();
    await dispatch(retry);
    expect(generated()).toEqual([primary,imported]);
  });

  it('lets a valid warm ranking use an imported model as the actual primary',async()=>{
    const rank=vi.fn((_route,models)=>[...models].reverse());
    const recordAppliedReorder=vi.fn();
    const wiring=make({decisionRanker:{rank,recordAppliedReorder}});
    await dispatch(await wiring.prepare(context()));
    expect(generated()).toEqual([imported]);
    expect(rank.mock.calls[0][1]).toEqual([primary,imported]);
    expect(recordAppliedReorder).toHaveBeenCalledOnce();
  });

  it('prefers healthy imported model when fallback is demoted and leaves owner pins untouched',async()=>{
    markModelFailed(primary);
    await dispatch(await make().prepare(context()));
    expect(generated()).toEqual([imported]);
    resetProviderHealth();
    const wiring=make({getOwnerTextRouting:async()=>({assigned:primary,imported:[imported,'gemini-2.5-pro']}),
      decisionRanker:{rank:(_route,models)=>[...models].reverse()}});
    await dispatch(await wiring.prepare(context()));
    expect(generated()).toEqual([imported,primary]);
  });

  it('filters known-rejected/demoted imports before rotating a diverse bounded shortlist',async()=>{
    const a='gemini-2.5-flash',b='gemini-2.5-pro';
    markModelFailed(a);
    rememberRejectedModel(b,Date.now(),'generate/false/false/false/false/false/false');
    const healthy=['gemini-3.0-flash','gemini-3.1-flash','gemini-3.2-flash','gemini-3.3-flash','gemini-3.4-flash'];
    const bases=['gemini-base-a','gemini-base-b','gemini-base-c','gemini-base-d','gemini-base-e'];
    const rank=vi.fn((_route,models)=>models);
    const wiring=make({getOwnerTextRouting:async()=>({assigned:null,imported:[a,b,...healthy]}),
      resolveTextRouting:async()=>({fallbacks:bases,disabled:[],confirmed:true}),decisionRanker:{rank}});
    const real=Date.now();
    const clock=vi.spyOn(Date,'now').mockReturnValue(real);
    try {
      await wiring.prepare(context());
      const first=rank.mock.lastCall[1]; expect(first).toHaveLength(8); expect(first.slice(0,5)).toEqual(bases);
      expect(first.slice(5).every(id=>healthy.includes(id))).toBe(true);
      clock.mockReturnValue(real+300000);
      // Keep the same eligible universe: model demotion is only 30s.
      markModelFailed(a);
      await wiring.prepare(context());
      expect(rank.mock.lastCall[1].slice(5)).not.toEqual(first.slice(5));
    } finally { clock.mockRestore(); }
  });

  it('keeps imported deterministic recovery when Decision is off, but still honors explicit owner assignment',async()=>{
    const rank=vi.fn((_route,models)=>[...models].reverse());
    const wiring=make({decisionRanker:{rank},isDecisionEnabled:async()=>false});
    const prepared=await wiring.prepare(context());
    await dispatch(prepared);
    expect(generated()).toEqual([primary]);
    const fallback=await prepared.retry({providerStatus:404,credentialId});
    expect(fallback).toBeTruthy();
    await dispatch(fallback);
    const pinned=make({getOwnerTextRouting:async()=>({assigned:imported,imported:[imported]}),isDecisionEnabled:async()=>false});
    await dispatch(await pinned.prepare(context()));
    expect(generated()).toEqual([primary,imported,imported]);
    expect(rank).not.toHaveBeenCalled();
  });

  it('restores deterministic routing when Decision toggles off during preparation',async()=>{
    const allowed=vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const rank=vi.fn((_route,models)=>[...models].reverse());
    const recordAppliedReorder=vi.fn();
    const wiring=make({decisionRanker:{rank,recordAppliedReorder},isDecisionEnabled:allowed});
    await dispatch(await wiring.prepare(context()));
    expect(generated()).toEqual([primary]);
    expect(recordAppliedReorder).not.toHaveBeenCalled();
  });

  it('still quarantines a real provider 401 if Decision is switched off before recovery',async()=>{
    let enabled=true, removed=false;
    const quarantineKey=vi.fn(async()=>true);
    const ring={drop:vi.fn(()=>{removed=true;}),blockApi:vi.fn()};
    const wiring=make({decisionRanker:{rank:(_route,models)=>[...models].reverse()},isDecisionEnabled:async()=>enabled,
      quarantineKey,ring,selectCredential:async()=>removed?alternate:credentialId});
    vi.mocked(generateContent).mockResolvedValueOnce({status:401,data:{}});
    const prepared=await wiring.prepare(context());
    const bad=await dispatch(prepared);
    expect(bad).toMatchObject({status:'FAILED',providerStatus:401,providerErrorClass:'KEY_INVALID',retryable:true});
    enabled=false;
    const fallback=await prepared.retry({...bad,credentialId});
    expect(quarantineKey).toHaveBeenCalledExactlyOnceWith(credentialId,'KEY_INVALID',{operationId:expect.any(String)});
    expect(ring.drop).toHaveBeenCalledExactlyOnceWith(credentialId);
    expect(fallback.credentialId).toBe(alternate);
    await dispatch(fallback);
    expect(generated()).toEqual([imported,primary]);
  });

  it('blocks ranking-only promoted dispatch after toggle, then recovers with deterministic baseline',async()=>{
    let enabled=true;
    const wiring=make({decisionRanker:{rank:(_route,models)=>[...models].reverse()},isDecisionEnabled:async()=>enabled});
    const prepared=await wiring.prepare(context());
    enabled=false;
    const declined=await dispatch(prepared);
    expect(declined).toEqual({status:'FAILED',usage:null,retryable:true,retryReason:'decision_disabled'});
    expect(generated()).toEqual([]);
    const fallback=await prepared.retry({...declined,credentialId});
    await dispatch(fallback);
    expect(generated()).toEqual([primary]);
    const importedRetry=await prepared.retry({providerStatus:404,credentialId});
    await dispatch(importedRetry);
    expect(generated()).toEqual([primary,imported]);
  });
  it('bounds deterministic fallback to five configured models plus three approved imports and never ranks with key unavailable', async()=>{
    const bases=Array.from({length:7},(_,i)=>'gemini-base-'+i);
    const imports=Array.from({length:9},(_,i)=>'gemini-'+i+'-flash');
    const rank=vi.fn(), isDecisionEnabled=vi.fn(async()=>true);
    const wiring=make({ getOwnerTextRouting:async()=>({assigned:null, imported:imports}),
      resolveTextRouting:async()=>({fallbacks:bases,disabled:[],confirmed:true}),
      decisionRanker:{rank,available:()=>false},isDecisionEnabled });
    const p=await wiring.prepare(context());
    await dispatch(p);
    for(let i=0;i<7;i++){
      const next=await p.retry({providerStatus:404,credentialId});
      expect(next).toBeTruthy(); await dispatch(next);
    }
    expect(await p.retry({providerStatus:404,credentialId})).toBeNull();
    expect(generated().slice(0,5)).toEqual(bases.slice(0,5));
    expect(generated().slice(5).every(model=>imports.includes(model))).toBe(true);
    expect(new Set(generated()).size).toBe(8); expect(rank).not.toHaveBeenCalled();
    expect(isDecisionEnabled).not.toHaveBeenCalled();
  });

});
