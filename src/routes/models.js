import { listAllModels, listKnownModelNames, getModelStats, resetModelStats } from '../redis/modelHealth.js';
import {
  getModelConfig,
  updateModelConfig,
  addFallbackModel,
  removeFallbackModel,
  getFallbackModels,
  getActiveFallbackModels,
  toggleFallbackModelStatus,
  getImageModels,
  ALL_SUPPORTED_MODELS,
} from '../redis/modelConfig.js';
import { requireOwner } from '../auth/roles.js';
import { modelRouting } from '../gateway/modelRouting.js';
import { getGeminiCatalog } from '../services/geminiCatalog.js';
import { config } from '../config.js';
import { activeDecisionKey, DECISION_MODEL, modelDecisionRanker } from '../gateway/modelDecisionRouting.js';
import { getDecisionRoutingControl, setDecisionRoutingControl } from '../gateway/decisionRoutingControl.js';

const DECISION_COUNTERS = Object.freeze([
  'eligible','cacheHits','misses','backgroundAttempts','accepted','abstained','failed',
  'reordered','appliedReorders','cacheEntries','inFlight','backoffMs','throttled','coldBaseline',
]);

async function defaultDecisionStatus() {
  const control=await getDecisionRoutingControl();
  return {
    gatewayHttpEnabled: config.gatewayHttpEnabled === true,
    routingEnabled: control.enabled && Boolean(activeDecisionKey()),
    decisionTransportAvailable: Boolean(activeDecisionKey()),
    configuredEnabled:control.configuredEnabled,
    deploymentAllowed:control.deploymentAllowed,
    defaultEnabled:control.defaultEnabled,
    settingAvailable:control.available,
    shadowEnabled: config.gatewayDecisionShadowEnabled === true,
    counters: modelDecisionRanker.snapshot?.() ?? modelDecisionRanker.status?.() ?? null,
  };
}


export async function modelsRoutes(fastify, {
  routing = modelRouting, catalog = getGeminiCatalog, decisionStatus = defaultDecisionStatus, decisionSet=setDecisionRoutingControl,
  knownModelNames = listKnownModelNames, activeFallbacks = getActiveFallbackModels, now = Date.now,
} = {}) {
  // Only display names discovered through health records, never configuration,
  // credential capacity, permissions, availability decisions or health values.
  const namesTtlMs = 5000;
  let namesSnapshot = null, namesInFlight = null;
  async function catalogNames() {
    const age = namesSnapshot ? now() - namesSnapshot.at : -1;
    if (age >= 0 && age < namesTtlMs) return namesSnapshot.values;
    if (!namesInFlight) {
      namesInFlight = Promise.resolve().then(knownModelNames).then(values => {
        if (!Array.isArray(values)) throw new Error('Model catalogue unavailable');
        const copy = [...values];
        namesSnapshot = { at:now(), values:copy };
        return copy;
      }).finally(() => { namesInFlight = null; });
    }
    return namesInFlight;
  }
  const owner = { preHandler: [requireOwner] };
  // Owner-only controls and numeric process counters; no provider/user data.
  const decisionOwner=async(request,reply)=>{
    if(request.user?.impersonated||request.user?.supportSession)return reply.code(403).send({error:'Forbidden: Owner only',code:'FORBIDDEN'});
    return requireOwner(request,reply);
  };
  async function sendDecisionStatus(reply){
    reply.header('Cache-Control','no-store');
    try{
      const status=await decisionStatus();
      const gatewayHttp=status?.gatewayHttpEnabled===true;
      const routing=status?.routingEnabled===true;
      const shadow=status?.shadowEnabled===true;
      const counters=Object.fromEntries(DECISION_COUNTERS.flatMap(key=>{
        const value=status?.counters?.[key];
        return Number.isSafeInteger(value)&&value>=0?[[key,value]]:[];
      }));
      return {
        decision_model:DECISION_MODEL,
        gateway_http_enabled:gatewayHttp,
        routing_enabled:routing,
        ...(typeof status?.decisionTransportAvailable==='boolean'&&{decision_transport_available:status.decisionTransportAvailable}),
        configured_enabled:typeof status?.configuredEnabled==='boolean'?status.configuredEnabled:null,
        deployment_allowed:status?.deploymentAllowed===true,
        default_enabled:status?.defaultEnabled===true,
        setting_available:status?.settingAvailable===true,
        shadow_enabled:shadow,
        effective_mode:!gatewayHttp?'gateway_disabled':routing?'active_advisory':shadow?'shadow_only':'deterministic',
        stats_scope:'current_process_since_startup',
        counters:Object.keys(counters).length?counters:null,
        counters_are_not_actual_model_served:true,
      };
    }catch{return reply.code(503).send({error:'Decision routing status temporarily unavailable'});}
  }
  fastify.get('/v1/models/gateway-routing/decision-status',{preHandler:decisionOwner},async(_request,reply)=>sendDecisionStatus(reply));
  fastify.patch('/v1/models/gateway-routing/decision-status',{preHandler:decisionOwner,bodyLimit:1024},async(request,reply)=>{
    reply.header('Cache-Control','no-store');
    const body=request.body;
    // Manual shape validation avoids AJV coercing strings into booleans or
    // silently dropping unexpected properties.
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!Object.hasOwn(body,'enabled')||typeof body.enabled!=='boolean')
      return reply.code(400).send({error:'Provide enabled as a boolean',code:'INVALID_DECISION_SETTING'});
    try{await decisionSet(body.enabled);return sendDecisionStatus(reply);}
    catch(error){
      if(error?.code==='DECISION_DEPLOYMENT_DISABLED')return reply.code(409).send({error:'Decision routing is disabled by the deployment safety switch.',code:error.code});
      return reply.code(503).send({error:'Decision routing change could not be confirmed. Refresh before retrying.',code:'DECISION_SETTING_UNCONFIRMED'});
    }
  });
  fastify.get('/v1/models/gateway-routing', owner, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try { return await routing.getRouting(); }
    catch { return reply.code(503).send({ error: 'Gateway model configuration temporarily unavailable' }); }
  });
  fastify.get('/v1/models/gemini-catalog', owner, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try { return { models: await catalog() }; }
    catch { return reply.code(503).send({ error: 'Gemini catalog temporarily unavailable' }); }
  });
  fastify.patch('/v1/models/gateway-routing', { ...owner, bodyLimit: 64 * 1024 }, async (request, reply) => {
    try { return await routing.patch(request.body); }
    catch (err) {
      if (err.code === 'INVALID_ROUTING_CHANGE') return reply.code(400).send({ code: err.code, error: 'Unknown or incompatible model assignment or import' });
      return reply.code(503).send({ error: 'Gateway model configuration temporarily unavailable' });
    }
  });
  // ── Public/User authenticated ─────────────────────────────────────────────

  // GET /v1/models/available — returns flat array of model names for dropdowns
  fastify.get('/v1/models/available', async () => {
    const [names, configModels] = await Promise.all([
      catalogNames(),
      activeFallbacks(),
    ]);

    // Only the known-name display snapshot is reused. Resolve the current
    // configured model chain individually, as before.
    const allModels = new Set([
      ...names,
      ...configModels,
      ...ALL_SUPPORTED_MODELS
    ]);

    return { models: Array.from(allModels) };
  });

  // ── Admin-only ────────────────────────────────────────────────────────────

  // GET /v1/models — live health stats for all models
  fastify.get('/v1/models', { preHandler: [requireOwner] }, async () => {
    return { models: await listAllModels() };
  });

  // GET /v1/models/:name/stats — stats for one model
  fastify.get('/v1/models/:name/stats', { preHandler: [requireOwner] }, async (request, reply) => {
    const stats = await getModelStats(request.params.name);
    if (!stats.last_updated) {
      reply.status(404);
      return { error: 'No data for this model yet' };
    }
    return stats;
  });

  // PATCH /v1/models/:name — reset health counters
  fastify.patch('/v1/models/:name', {
    preHandler: [requireOwner],
    schema: {
      body: {
        type: 'object',
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['reset'] },
        },
      },
    },
  }, async (request, reply) => {
    const { name } = request.params;
    if (request.body.action === 'reset') {
      await resetModelStats(name);
      return { status: 'reset', model: name };
    }
    reply.status(400);
    return { error: `Unknown action: ${request.body.action}`, code: 'BAD_ACTION' };
  });

  // ── Fallback chain config ─────────────────────────────────────────────────

  // GET /v1/models/config — view primary model and ordered fallback chain
  fastify.get('/v1/models/config', { preHandler: [requireOwner] }, async () => {
    return await getModelConfig();
  });

  // PATCH /v1/models/config — update primary model and/or replace entire fallback list
  fastify.patch('/v1/models/config', {
    preHandler: [requireOwner],
    schema: {
      body: {
        type: 'object',
        properties: {
          primary_model:   { type: 'string', minLength: 1 },
          fallback_models: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        },
      },
    },
  }, async (request, reply) => {
    const { primary_model, fallback_models } = request.body ?? {};
    if (!primary_model && !fallback_models) {
      reply.status(400);
      return { error: 'Provide at least one of primary_model or fallback_models', code: 'BAD_REQUEST' };
    }
    await updateModelConfig({ primaryModel: primary_model, fallbackModels: fallback_models });
    return await getModelConfig();
  });

  // POST /v1/models/config/fallback — add a model to the fallback chain
  fastify.post('/v1/models/config/fallback', {
    preHandler: [requireOwner],
    schema: {
      body: {
        type: 'object',
        required: ['model'],
        properties: {
          model:    { type: 'string', minLength: 1 },
          position: { type: 'string', enum: ['start', 'end'] },
        },
      },
    },
  }, async (request, reply) => {
    const { model, position = 'end' } = request.body;
    const result = await addFallbackModel(model, position);
    if (!result.added) {
      reply.status(409);
      return { error: 'Model already in fallback list', code: 'ALREADY_EXISTS', model };
    }
    return { added: true, model, ...(await getModelConfig()) };
  });

  // DELETE /v1/models/config/fallback/:name — remove a model from the fallback chain
  fastify.delete('/v1/models/config/fallback/:name', { preHandler: [requireOwner] }, async (request, reply) => {
    const { name } = request.params;
    const result = await removeFallbackModel(name);
    if (!result.removed) {
      reply.status(404);
      return { error: 'Model not in fallback list', code: 'NOT_FOUND', model: name };
    }
    return { removed: true, model: name, ...(await getModelConfig()) };
  });

  // POST /v1/models/config/fallback/:name/toggle — toggle disabled state
  fastify.post('/v1/models/config/fallback/:name/toggle', {
    preHandler: [requireOwner],
    schema: {
      body: {
        type: 'object',
        required: ['disabled'],
        properties: { disabled: { type: 'boolean' } },
      },
    },
  }, async (request, reply) => {
    const { name } = request.params;
    const { disabled } = request.body;
    const result = await toggleFallbackModelStatus(name, disabled);
    if (!result.updated) {
      reply.status(404);
      return { error: 'Model not in fallback list', code: 'NOT_FOUND', model: name };
    }
    return { toggled: true, model: name, disabled, ...(await getModelConfig()) };
  });

  // ── Image model config ────────────────────────────────────────────────────

  // GET /v1/models/config/image — view image generation models
  fastify.get('/v1/models/config/image', { preHandler: [requireOwner] }, async () => {
    return { image_models: await getImageModels() };
  });

  // PUT /v1/models/config/image — replace entire image models list
  fastify.put('/v1/models/config/image', {
    preHandler: [requireOwner],
    schema: {
      body: {
        type: 'object',
        required: ['image_models'],
        properties: {
          image_models: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        },
      },
    },
  }, async (request, reply) => {
    const { image_models } = request.body;
    const redis = (await import('../redis/client.js')).getRedis();
    await redis.hset('model:config', 'image_models', JSON.stringify(image_models));
    const { savePersistentConfig } = await import('../db/config.js');
    await savePersistentConfig('image_models', { image_models });
    return { image_models };
  });
}
