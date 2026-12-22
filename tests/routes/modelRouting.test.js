import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createCatalogReader, catalogEntry } from '../../src/services/geminiCatalog.js';
import { createRoutingStore } from '../../src/gateway/modelRouting.js';
import { modelsRoutes } from '../../src/routes/models.js';

const entries = [
  ['gemini-3.5-flash-lite', 'generateContent'], ['gemini-3.5-transcribe-live', 'bidiGenerateContent'],
  ['gemini-embedding-2', 'embedContent'], ['gemini-3.8-live', 'bidiGenerateContent'],
  ['gemini-decision-1', 'createDecision'], ['gemini-nano-banana-2.1', 'generateContent'],
].map(([id, method]) => ({ name: 'models/' + id, displayName: id, supportedGenerationMethods: [method] }));
const models = entries.map(catalogEntry);

function fixture() {
  const doc = { imported: {}, assignments: {} };
  const col = { findOne: async () => structuredClone(doc), findOneAndUpdate: vi.fn(async (_, update) => {
    for (const [path,value] of Object.entries(update.$set)) {
      if (path.includes('.')) { const [section,key] = path.split('.'); doc[section][key] = value; }
    }
    for (const path of Object.keys(update.$unset ?? {})) delete doc.assignments[path.split('.')[1]];
    return structuredClone(doc);
  }) };
  const options = { catalog: async () => models, collection: async () => col, textDefault: async () => 'gemini-flash-latest' };
  return { store: createRoutingStore(options), options, col };
}

describe('owner Gemini catalog and routing', () => {
  it('classifies capabilities, including display-only models, and paginates without exposing credentials', async () => {
    expect(models.map(m => m.kinds)).toEqual([['generate','stream'],['transcribe'],['embed'],['live_voice'],[],[]]);
    const release = vi.fn();
    const request = vi.fn().mockResolvedValueOnce(Response.json({ models: entries.slice(0,2), nextPageToken: 'page2' }))
      .mockResolvedValueOnce(Response.json({ models: entries.slice(2) }));
    const load = createCatalogReader({ acquire: async () => ({ credentialId:'test-id' }), material: async () => 'test-secret',
      release, request });
    const [first, second] = await Promise.all([load(), load()]);
    expect(first).toEqual(second);
    expect(await load()).toHaveLength(6);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][0].searchParams.get('pageToken')).toBe('page2');
    expect(JSON.stringify(first)).not.toContain('test-secret');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('isolates malformed model rows and falls back to a plain model label', async () => {
    const load = createCatalogReader({
      acquire: async () => ({ credentialId: 'fixture' }), material: async () => 'fixture-key',
      release: async () => {},
      request: async () => Response.json({ models: [
        null, { name: 17 },
        { name: 'models/gemini-3.5-flash-lite', displayName: { label: 'fixture' },
          supportedGenerationMethods: [null, 'generateContent', { method: 'ignored' }] },
        { name: 'models/gemini-embedding-2', displayName: ' Fixture embeddings ', supportedGenerationMethods: ['embedContent'] },
      ] }),
    });
    await expect(load()).resolves.toEqual([
      { id: 'gemini-3.5-flash-lite', display_name: 'gemini-3.5-flash-lite', kinds: ['generate', 'stream'] },
      { id: 'gemini-embedding-2', display_name: 'Fixture embeddings', kinds: ['embed'] },
    ]);
  });

  it('rejects malformed response envelopes and releases the catalogue credential', async () => {
    const release = vi.fn();
    const load = createCatalogReader({
      acquire: async () => ({ credentialId: 'fixture' }), material: async () => 'fixture-key',
      release, request: async () => Response.json(null),
    });
    await expect(load()).rejects.toThrow('Invalid catalog');
    expect(release).toHaveBeenCalledOnce();
  });

  it('only advertises speech on a speech provider model with generation support', () => {
    expect(catalogEntry({ name: 'models/gemini-3.1-flash-tts-preview', supportedGenerationMethods: ['generateContent'] }))
      .toMatchObject({ kinds: ['speak'] });
    expect(catalogEntry({ name: 'models/gemini-3.1-flash-tts-preview', supportedGenerationMethods: 'generateContent' }))
      .toMatchObject({ kinds: [] });
    expect(catalogEntry({ name: 1 })).toBeNull();
  });

  it('reads the catalog from the enforced shared pool and releases on repeated continuation', async () => {
    const acquire = vi.fn(async () => ({ credentialId: 'fixture' }));
    const release = vi.fn();
    const request = vi.fn(async () => Response.json({ models: entries, nextPageToken: 'repeated' }));
    const load = createCatalogReader({ acquire, material: async () => 'fixture', request, release, poolMode: () => 'enforce' });
    await expect(load()).rejects.toThrow('Invalid catalog continuation');
    expect(acquire).toHaveBeenCalledExactlyOnceWith({ product: 'shared', ttlMs: 20_000 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledOnce();
  });

  it('falls back to the profile default when the routing lookup is unavailable', async () => {
    const store = createRoutingStore({ collection: async () => ({ findOne: async () => { throw new Error('fixture'); } }) });
    await expect(store.getAssignedModel('flow', 'flow_speak')).resolves.toBeNull();
  });

  it('persists imports and scoped assignments in one durable update, reads after restart and resets', async () => {
    const { store, col, options } = fixture();
    const target = { product: 'flow', operation: 'flow_live', model: models[1].id };
    const result = await store.patch({ import_models: [target.model, target.model], assignments: [target] });
    expect(result.imported).toEqual([models[1]]);
    expect(col.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(store.getApiAssignedModel('flow', 'flow_live')).toBe(target.model);
    expect(col.findOneAndUpdate.mock.calls[0][2].writeConcern).toEqual({ w:'majority' });
    expect(await createRoutingStore(options).getAssignedModel('flow','flow_live')).toBe(target.model);
    expect(await store.getAssignedModel('dictation','dictation_live')).toBeNull();
    expect(result.routes.find(r => r.operation === 'flow_ask').default_model).toBe('gemini-flash-latest');
    await store.patch({ assignments: [{ ...target, model: null }] });
    expect(await store.getAssignedModel('flow','flow_live')).toBeNull();
  });

  it('returns the default cold and the last API assignment during an expired refresh', async () => {
    const cold = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const dbRead = vi.fn().mockReturnValueOnce(cold.promise).mockReturnValueOnce(pending.promise);
    const store = createRoutingStore({ collection: async () => ({ findOne: dbRead }) });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      expect(store.getApiAssignedModel('api', 'api_chat')).toBeNull();
      expect(store.getApiAssignedModel('api', 'api_chat')).toBeNull();
      const firstOrdinaryRead = store.getAssignedModel('api', 'api_chat');
      cold.resolve({ assignments: { 'api/api_chat': 'initial-model' } });
      expect(await firstOrdinaryRead).toBe('initial-model');
      clock.mockReturnValue(5000);
      expect(store.getApiAssignedModel('api', 'api_chat')).toBe('initial-model');
      expect(store.getApiAssignedModel('api', 'api_chat')).toBe('initial-model');

      const ordinaryRead = store.getAssignedModel('api', 'api_chat');
      pending.resolve({ assignments: { 'api/api_chat': 'new-model' } });
      expect(await ordinaryRead).toBe('new-model');
      expect(store.getApiAssignedModel('api', 'api_chat')).toBe('new-model');
      expect(dbRead).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects unknown models, operations, incompatible models and unsupported patch shapes without writes', async () => {
    const { store, col } = fixture();
    const target = { product:'flow', operation:'flow_live', model:models[0].id };
    for (const change of [{}, {other:true}, {import_models:null}, {import_models:['gemini-unknown']},
      {assignments:[target]}, {import_models:[target.model], assignments:[target]},
      {assignments:[{ ...target, operation:'unsafe', model:null }]}, {assignments:[null]}]) {
      await expect(store.patch(change)).rejects.toMatchObject({ code:'INVALID_ROUTING_CHANGE' });
    }
    expect(col.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('protects every route and sanitizes catalog errors', async () => {
    const app = Fastify();
    const catalog = vi.fn().mockRejectedValue(new Error('test-secret'));
    app.addHook('onRequest', async req => { req.user = { role:req.headers.role }; });
    app.register(modelsRoutes, { routing:fixture().store, catalog });
    try {
      for (const role of ['user','admin']) for (const [method,suffix] of [
        ['GET','gateway-routing'],['PATCH','gateway-routing'],['GET','gemini-catalog']]) {
        expect((await app.inject({ method, url:'/v1/models/' + suffix, headers:{ role } })).statusCode).toBe(403);
      }
      expect(catalog).not.toHaveBeenCalled();
      const failure = await app.inject({ url:'/v1/models/gemini-catalog', headers:{role:'owner'} });
      expect(failure.statusCode).toBe(503);
      expect(failure.body).not.toContain('test-secret');
      const result = await app.inject({ method:'PATCH', url:'/v1/models/gateway-routing', headers:{role:'owner'}, payload:{ import_models:[models[0].id] } });
      expect(result.json().imported).toEqual([models[0]]);
    } finally { await app.close(); }
  });
});


describe('Decision routing status', () => {
  it('reports runtime flags and numeric process counters only to a non-impersonating owner', async () => {
    const app = Fastify();
    const decisionStatus = vi.fn().mockReturnValue({
      gatewayHttpEnabled:true, routingEnabled:false, configuredEnabled:false,deploymentAllowed:true,defaultEnabled:true,settingAvailable:true,shadowEnabled:true,
      counters:{eligible:10,cacheHits:6,appliedReorders:2,cacheEntries:4,account:'private',prompt:'private',failed:-1,misses:NaN}
    });
    app.addHook('onRequest', async req => {
      req.user={role:req.headers.role,impersonated:req.headers.impersonated==='yes',supportSession:req.headers.support==='yes'};
    });
    app.register(modelsRoutes,{routing:fixture().store,decisionStatus});
    const url='/v1/models/gateway-routing/decision-status';
    try {
      for(const headers of [{role:'user'},{role:'admin'},{role:'owner',impersonated:'yes'},{role:'owner',support:'yes'}])
        expect((await app.inject({url,headers})).statusCode).toBe(403);
      expect(decisionStatus).not.toHaveBeenCalled();
      const response=await app.inject({url,headers:{role:'owner'}});
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toEqual({
        decision_model:'gemini-decision-2',gateway_http_enabled:true,routing_enabled:false,configured_enabled:false,deployment_allowed:true,default_enabled:true,setting_available:true,shadow_enabled:true,
        effective_mode:'shadow_only',stats_scope:'current_process_since_startup',
        counters:{eligible:10,cacheHits:6,appliedReorders:2,cacheEntries:4},counters_are_not_actual_model_served:true,
      });
      expect(response.body).not.toContain('private');
      decisionStatus.mockReturnValue({gatewayHttpEnabled:true,routingEnabled:true,shadowEnabled:true,counters:{}});
      expect((await app.inject({url,headers:{role:'owner'}})).json()).toMatchObject({effective_mode:'active_advisory',counters:null});
      decisionStatus.mockReturnValue({gatewayHttpEnabled:true,routingEnabled:false,shadowEnabled:false});
      expect((await app.inject({url,headers:{role:'owner'}})).json()).toMatchObject({effective_mode:'deterministic'});
      decisionStatus.mockReturnValue({gatewayHttpEnabled:false,routingEnabled:true,shadowEnabled:true});
      expect((await app.inject({url,headers:{role:'owner'}})).json()).toMatchObject({effective_mode:'gateway_disabled'});
      decisionStatus.mockRejectedValue(new Error('sensitive fixture details'));
      const error=await app.inject({url,headers:{role:'owner'}});
      expect(error.statusCode).toBe(503);
      expect(error.body).not.toContain('sensitive');
    } finally {await app.close();}
  });
});


describe('model display catalogue hot path',()=>{
  it('coalesces name-only reads and keeps fallback configuration fresh across cache hits',async()=>{
    const app=Fastify();
    let clock=1000, chain=['configured-old'];
    const gate=Promise.withResolvers();
    const known=vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue(['observed-new']);
    const fallback=vi.fn(async()=>chain);
    app.register(modelsRoutes,{knownModelNames:known,activeFallbacks:fallback,now:()=>clock});
    try {
      const a=app.inject({url:'/v1/models/available'});
      const b=app.inject({url:'/v1/models/available'});
      gate.resolve(['observed-old','configured-old']);
      expect((await a).json().models).toContain('observed-old');
      expect((await b).json().models).toContain('configured-old');
      expect(known).toHaveBeenCalledTimes(1);
      expect(fallback).toHaveBeenCalledTimes(2);
      chain=['configured-new'];
      expect((await app.inject({url:'/v1/models/available'})).json().models).toContain('configured-new');
      expect(known).toHaveBeenCalledTimes(1);
      clock+=5001;
      const models=(await app.inject({url:'/v1/models/available'})).json().models;
      expect(models).toContain('observed-new');
      expect(models).not.toContain('observed-old');
      expect(known).toHaveBeenCalledTimes(2);
      expect(fallback).toHaveBeenCalledTimes(4);
    } finally {await app.close();}
  });
});
