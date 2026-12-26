import Fastify from 'fastify';
import { mkdirSync } from 'fs';
import sensible from '@fastify/sensible';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import { authenticate } from './auth/middleware.js';
import { requireAdmin, requireOwner } from './auth/roles.js';
import { authRoutes } from './routes/auth.js';
import { healthRoutes } from './routes/health.js';
import { generateRoutes } from './routes/generate.js';
import { gatewayInferenceRoutes } from './routes/gatewayInference.js';
import { gatewayUsageRoutes } from './routes/gatewayUsage.js';
import { gatewayLiveRoutes } from './routes/gatewayLive.js';
import { createLiveCleanup } from './gateway/live/liveCleanup.js';
import { gatewayStatusRoutes } from './routes/gatewayStatus.js';
import { gatewayCapabilitiesRoutes } from './routes/gatewayCapabilities.js';
import { createGatewayWiring } from './gateway/gatewayWiring.js';
import { resolveAdminTextRouting } from './gateway/adminTextModel.js';
import { getAssignedModel, getApiAssignedModel, getTextRouting, getApiTextRouting } from './gateway/modelRouting.js';
import { modelDecisionRanker } from './gateway/modelDecisionRouting.js';
import { isDecisionRoutingEnabled } from './gateway/decisionRoutingControl.js';
import { createGatewayLiveWiring } from './gateway/gatewayLiveWiring.js';
import { systemRoutes } from './routes/system.js';
import { keysRoutes } from './routes/keys.js';
import { modelsRoutes } from './routes/models.js';
import { modelRecommendationRoutes } from './routes/modelRecommendation.js';
import { streamRoutes } from './routes/stream.js';
import { analyticsRoutes } from './routes/analytics.js';
import { batchRoutes } from './routes/batch.js';
import { batchStatusRoutes, queueRoutes } from './routes/queue.js';
import { metricsRoutes, prometheusMetricsRoutes } from './routes/metrics.js';
import { debugRoutes } from './routes/debug.js';
import { usersRoutes } from './routes/users.js';
import { developerKeyRoutes } from './routes/developerKeys.js';
import { developerApiRoutes } from './routes/developerApi.js';
import { developerOpenApiOptions, developerOpenApiRoutes } from './developer/openapi.js';
import { ticketsRoutes } from './routes/tickets.js';
import { toolsRoutes } from './routes/tools.js';
import { appsRoutes } from './routes/apps.js';
import { checkMaintenanceMode, generationAdmissionProblem } from './middleware/systemChecks.js';
import { adminSystemRoutes } from './routes/admin/system.js';
import { adminAlertsRoutes } from './routes/admin/alerts.js';
import { adminHealthRoutes } from './routes/admin/health.js';
import { adminGatewayUsageRoutes } from './routes/admin/gatewayUsage.js';
import { adminGatewayKeyRoutes } from './routes/admin/gatewayKeys.js';
import { adminDeveloperKeyRoutes } from './routes/admin/developerKeys.js';
import { createReadinessGate } from './middleware/readiness.js';
import { adminAuditRoutes } from './routes/admin/audit.js';
import { adminToolsRoutes } from './routes/admin/tools.js';
import { adminAnnouncementsRoutes } from './routes/admin/announcements.js';
import { announcementsRoutes } from './routes/announcements.js';
import { referralRoutes } from './routes/referrals.js';
import { config } from './config.js';
import { getGatewayTokenLimits } from './redis/systemConfig.js';
import { serializeRequestForLog } from './logging/requestSerializer.js';
import { buildLoggerOptions } from './logging/loggerOptions.js';
import { flowScheduledTaskRoutes } from './routes/flowScheduledTasks.js';
import { composioRoutes, composio } from './routes/composio.js';
import { getDb } from './db/client.js';
import { createReadOnlyProjectConnection, readReadOnlyConnectionConfig, verifyReadOnlyConnectIngress, readOnlyConnectionProofAllowed, verifyRenderReadOnlyIngressProbe, isReadOnlyProjectConnection } from './services/readOnlyProjectConnection.js';
import { createReadOnlyConnectionCurrentPrincipal } from './services/readOnlyConnectionNativeIdentity.js';
import { createReadOnlyConnectionBrowserAuth, browserAuthRoutes } from './services/readOnlyConnectionBrowserAuth.js';
import { readOnlyProjectConnectionBrowserRoutes } from './routes/readOnlyProjectConnectionRoutes.js';
import { composioActionRoutes } from './routes/composioActionRoutes.js';
import { projectVerifierCapabilityRoutes } from './routes/composioProjectVerifierRoutes.js';
import { readProductionProjectBootstrap } from './services/productionProjectBootstrap.js';
import { createProductionNativeVerifierBindings } from './services/productionNativeVerifierBindings.js';
import { createReviewedComposioAdapter } from './routes/composioReviewedAdapter.js';
import { safeNotFoundHandler, safeRouterErrors } from './logging/routingErrors.js';
import { verifyLocalStageBootstrap, loopbackAddress } from './services/localStagingTrust.js';
import { composeLocalStaging, localStageBoundary, stagingCapabilityRoutes } from './services/localStagingComposition.js';


function corsPath(request) {
  const matched = request.routeOptions.url;
  if (matched && !matched.includes('*')) return matched;

  // The wildcard preflight has no matched endpoint. Match the router's
  // unreserved character decoding without converting encoded path separators.
  try {
    const url = request.url;
    const path = url.startsWith('/') ? url.split(/[?#]/, 1)[0] : new URL(url).pathname;
    return path.replace(/%[\da-f]{2}/gi, escape => {
      const character = String.fromCharCode(Number.parseInt(escape.slice(1), 16));
      return /^[a-z0-9._~-]$/i.test(character) ? character : escape;
    });
  } catch {
    return '';
  }
}

// When provided, isReady gates enabled /v1 and Developer API routes until startup completes.
export function buildServer({ gateway, developerApi, isReady, staging } = {}) {
  const stageRequested=staging!==undefined;
  const stageBinding=verifyLocalStageBootstrap(staging);
  const readOnlyConnectConfig=stageRequested?null:readReadOnlyConnectionConfig();
  mkdirSync('uploads/payments', { recursive: true });
  mkdirSync('uploads/tickets', { recursive: true });

  const fastify = Fastify({
    logger: buildLoggerOptions(),
    ...(readOnlyConnectConfig&&{disableRequestLogging:true}),
    ...(stageBinding&&{https:stageBinding.tls,trustProxy:false}),
    routerOptions: safeRouterErrors,
    // 1 MiB default; routes that accept base64 attachments set their own larger bodyLimit
    bodyLimit: 1024 * 1024,
  });

  fastify.setNotFoundHandler(safeNotFoundHandler);

  if(stageRequested){
    // Restrict the explicit stage listener itself, and independently enforce
    // the actual socket remote address at the route boundary.
    const listen=fastify.listen.bind(fastify);
    fastify.listen=(options,...args)=>{
      if(!options||typeof options!=='object'||!loopbackAddress(options.host)||Object.hasOwn(options,'path')||Object.hasOwn(options,'fd')){
        const error=Error('Local Stage1 must listen on an exact loopback address.');
        return typeof args[0]==='function'?queueMicrotask(()=>args[0](error)):Promise.reject(error);
      }
      return listen(options,...args);
    };
    // Explicit local Stage1 host surface only. Do not register ordinary auth,
    // generation, scheduled jobs, health dependency probes, or ambient provider
    // fallback. A failed staging proof leaves every stage route blocked.
    fastify.register(async stageRoutes=>{
      let stageComposition=null;
      if(stageBinding){try{stageComposition=await composeLocalStaging(stageBinding);}catch{stageComposition=null;}}
      stageRoutes.addHook('onRequest',localStageBoundary(stageBinding,stageComposition));
      stageRoutes.setErrorHandler((_error,_request,reply)=>reply.code(503).header('Cache-Control','no-store').send({code:'COMPOSIO_STAGING_UNAVAILABLE',error:'Local staging security capability unavailable.'}));
      stageRoutes.register(sensible);
      stageRoutes.register(composioActionRoutes,stageComposition?.adapter??createReviewedComposioAdapter());
      stageRoutes.register(stagingCapabilityRoutes,{composition:stageComposition});
      stageRoutes.get('/health',async()=>({status:'ok',stage:'local'}));
      if(stageComposition){
        stageRoutes.register(stageComposition.reviewAuthRoutes,stageComposition.reviewAuthOptions);
        stageRoutes.register(stageComposition.composioConnectionCallbackRoutes,stageComposition.callbackRoutesOptions);
        stageRoutes.register(async connected=>{
          connected.addHook('preHandler',stageComposition.authenticateNative);
          connected.register(composioRoutes,stageComposition.connectionOptions);
        });
        stageRoutes.get('/auth/v2/identity',{preHandler:stageComposition.authenticateNative},async(request,reply)=>reply.header('Cache-Control','no-store').send({user:{email:request.user.email,role:request.user.role,plan:request.user.plan,accountId:request.user.accountId},installation_id:request.user.installationId,product:'flow'}));
      }
    });
    return fastify;
  }


  if (isReady) {
    const readinessGate = createReadinessGate(isReady);
    fastify.addHook('onRequest', async (request, reply) => {
      // Let the feature's own onRequest hook return 404 before startup readiness.
      if (request.routeOptions.config?.developerApiFeature && !config.developerApiEnabled) return;
      return readinessGate(request, reply);
    });
  }

  fastify.register(sensible);
  fastify.register(multipart, {
    limits: {
      fileSize: 100 * 1024 * 1024, // 100 MB
      files: 1,
    },
  });
  const appCors = {
    origin: config.corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-AiMagic-Stream-Status'],
    exposedHeaders: ['Content-Disposition', 'Content-Length', 'Retry-After', 'X-Request-Id', 'X-Generation-Admission', 'X-Model-Used', 'X-Next-Cursor', 'X-AiMagic-Stream-Status'],
    credentials: true,
  };
  fastify.register(cors, {
    delegator(request, done) {
      const path = corsPath(request);
      if (path.startsWith('/v2/composio/') || path === '/v1/composio/staging-capabilities' || path === '/v3/composio/project-verifier' || path.startsWith('/v3/composio/project-verifier/')) return done(null, { origin: false });
      if (path === '/api/v1/openapi.json' || path === '/api/v1/openapi.yaml') return done(null, { origin: '*', methods: ['GET', 'HEAD'] });
      if (path === '/api/v1' || path.startsWith('/api/v1/')) return done(null, { origin: false });
      return done(null, appCors);
    },
  });

  fastify.register(swagger, developerOpenApiOptions);

  // Public routes — no auth required
  fastify.register(healthRoutes, { isReady });
  // Separate browser review and strict native V2 authorization are owned by
  // this route plugin, not by the generic bearer-only group. Disabled unless
  // an independently audited server capability is explicitly configured.
  fastify.register(composioActionRoutes,createReviewedComposioAdapter());
  fastify.register(stagingCapabilityRoutes);
  // Authenticate the independently provisioned production bootstrap and wire
  // actual native read-only identity/session bindings. No synthetic capability
  // is mounted. The route stays unavailable until a real external authority
  // and production connection capability are implemented and supplied.
  const productionBootstrap=readProductionProjectBootstrap();
  const nativeBindings=createProductionNativeVerifierBindings({bootstrap:productionBootstrap});
  const readOnlyConnectionRef={current:null};
  if(process.env.COMPOSIO_READONLY_CONNECT_INGRESS_PROBE_ENABLED==='true'){
    fastify.get('/v3/composio/project-verifier/ingress-probe',{logLevel:'silent'},async(request,reply)=>{
      reply.header('Cache-Control','no-store').header('Referrer-Policy','no-referrer');
      if(Object.keys(request.query??{}).length||request.headers.authorization||request.headers.cookie||
        !verifyRenderReadOnlyIngressProbe(request))return reply.code(403).send({state:'unavailable'});
      return reply.header('X-AiMagic-Read-Only-Connection',isReadOnlyProjectConnection(readOnlyConnectionRef.current)?'mounted':'ingress-only').code(204).send();
    });
  }
  fastify.register(async surface=>{
    if(readOnlyConnectConfig){
      try{
        const db=await getDb(),currentPrincipal=createReadOnlyConnectionCurrentPrincipal();
        let browserAuth;
        const connection=await createReadOnlyProjectConnection({config:readOnlyConnectConfig,db,sdk:composio(),currentPrincipal,
          authorizeBrowser:(...args)=>browserAuth?.authorizeBrowser(...args)});
        if(connection){
          browserAuth=await createReadOnlyConnectionBrowserAuth({db,reviewOrigin:readOnlyConnectConfig.origin,
            lookupSetup:connection.lookupSetup,currentPrincipal,verifyIngress:req=>verifyReadOnlyConnectIngress(req,readOnlyConnectConfig)});
          if(browserAuth){
            // Browser OTP and provider callback have separate encapsulated parsers.
            // Both require authenticated ingress and disabled request logging.
            surface.register(browserAuthRoutes,{browserAuth,reviewOrigin:readOnlyConnectConfig.origin});
            surface.register(readOnlyProjectConnectionBrowserRoutes,{connection});
            readOnlyConnectionRef.current=connection;
            return;
          }
        }
      }catch{/* Production setup remains unavailable on any missing prerequisite. */}
    }
    surface.register(projectVerifierCapabilityRoutes,{bootstrap:productionBootstrap,...nativeBindings});
  });
  const liveGateway = gateway ?? (config.gatewayLiveEnabled ? createGatewayLiveWiring({ getAssignedModel }) : {});
  let liveRelay;
  const acceptsLiveTraffic = () => (!isReady || isReady()) && liveRelay && !liveRelay.isDraining();
  async function checkCoatcardLive(user) {
    const profile = liveGateway.profiles?.coatcard?.coatcard_live;
    if (!acceptsLiveTraffic() || profile?.kind !== 'live' ||
        !profile.models.includes('live_voice') || profile.tools.length !== 0) return false;
    try {
      if (await generationAdmissionProblem() || !acceptsLiveTraffic()) return false;
      // Preparation checks for an eligible credential without acquiring a lease or calling a provider.
      const prepared = await liveGateway.prepareLive({
        user: { ...user, product: 'coatcard' }, profile,
        input: { operation: 'coatcard_live', model: 'live_voice', tools: [] },
      });
      return Boolean(prepared?.credentialId && acceptsLiveTraffic());
    } catch {
      return false;
    }
  }
  fastify.register(authRoutes, { checkCoatcardLive });
  fastify.register(developerOpenApiRoutes, { prefix: '/api/v1' });
  const apiGateway = developerApi?.gateway ?? createGatewayWiring({
    getAssignedModel: getApiAssignedModel,
    getOwnerTextRouting: getApiTextRouting, resolveTextRouting: resolveAdminTextRouting,
    decisionRanker: modelDecisionRanker, isDecisionEnabled: isDecisionRoutingEnabled,
    fastPathFor: () => true,
    providerLog: {
      warn(_message, { requestId }) {
        fastify.log.warn({ requestId }, 'Developer API provider dispatch did not complete');
      },
    },
  });
  fastify.register(developerApiRoutes, {
    prefix: '/api/v1', gateway: apiGateway, lookupKey: developerApi?.lookupKey, isReady, generationAdmissionProblem,
  });

  // Internal scrape endpoint uses a dedicated bearer secret; /v1/metrics stays
  // inside the owner-authenticated route group below.
  fastify.register(prometheusMetricsRoutes);

  // Protected routes — all /v1/* require a valid JWT
  fastify.register(async (instance) => {
    instance.addHook('preHandler', authenticate);
    // Maintenance mode check runs after auth so admins can bypass it
    instance.addHook('preHandler', checkMaintenanceMode);

    // System config (payment details, QR) — needed by payment modal for any
    // authenticated user; not admin-only.
    instance.register(systemRoutes);

    // ── User + Admin endpoints ───────────────────────────────────────────────
    // generate, stream, batch — rate-limited per user (via route-level preHandler)
    instance.register(generateRoutes);
    const httpGateway = gateway ?? (config.gatewayHttpEnabled ? createGatewayWiring({ getAssignedModel, getOwnerTextRouting: getTextRouting,
      resolveTextRouting: resolveAdminTextRouting, decisionRanker: modelDecisionRanker, isDecisionEnabled: isDecisionRoutingEnabled,
      getTokenLimitOverrides: getGatewayTokenLimits }) : {});
    instance.register(gatewayInferenceRoutes, { ...httpGateway, generationAdmissionProblem });
    instance.register(gatewayCapabilitiesRoutes, {
      ...(liveGateway.profiles && { profiles: liveGateway.profiles }),
      httpEnabled: typeof httpGateway.prepare === 'function' || typeof httpGateway.prepareStream === 'function' || typeof httpGateway.prepareEmbed === 'function' || typeof httpGateway.prepareSpeak === 'function',
      liveEnabled: typeof liveGateway.prepareLive === 'function' && typeof liveGateway.createUpstream === 'function',
    });
    instance.register(gatewayStatusRoutes, { profiles: httpGateway.profiles });
    instance.register(gatewayUsageRoutes);
    // Live stays unavailable until GATEWAY_LIVE_ENABLED=true or the server supplies prepareLive and createUpstream.
    instance.register(gatewayLiveRoutes, { ...liveGateway, generationAdmissionProblem, cleanup: liveGateway.cleanup ?? createLiveCleanup({ prepare: httpGateway.prepare }),
      onRelay(relay) { liveRelay = relay; liveGateway.onRelay?.(relay); },
    });
    instance.register(streamRoutes);
    instance.register(batchRoutes);
    instance.register(batchStatusRoutes);
    // analytics — /v1/logs & /v1/usage user-filtered; /v1/errors admin-only (inline)
    instance.register(analyticsRoutes);
    // users — /v1/users/me open; admin sub-routes protected inline
    instance.register(usersRoutes);
    instance.register(developerKeyRoutes);
    // tickets — ownership checked inline; admin-only mutate routes protected inline
    instance.register(ticketsRoutes);
    // tools — active tools visible to all; download tracked; admin CRUD inline
    instance.register(toolsRoutes);
    // apps — release catalog (all versions) for the downloadable desktop and mobile apps
    instance.register(appsRoutes);
    instance.register(composioRoutes,{getReadOnlyConnectionCapability:()=>readOnlyConnectionRef.current,
      readOnlyFence:async proof=>readOnlyConnectionProofAllowed(await getDb(),proof)});
    instance.register(flowScheduledTaskRoutes);
    // models — listing available models is public for chat settings; admin routes protected inline
    instance.register(modelsRoutes);
    instance.register(modelRecommendationRoutes);
    instance.register(referralRoutes);
    instance.register(announcementsRoutes);


    // ── Admin-only endpoints (Common) ────────────────────────────────────────
    instance.register(async (admin) => {
      admin.addHook('preHandler', requireAdmin);
      
      // Allow admins to view system health on the overview page
      admin.register(adminHealthRoutes);
      admin.register(adminGatewayUsageRoutes);
      admin.register(adminGatewayKeyRoutes);
    });

    // ── Owner-only endpoints (Sensitive) ─────────────────────────────────────
    instance.register(async (owner) => {
      owner.addHook('preHandler', requireOwner);

      owner.register(keysRoutes);
      owner.register(queueRoutes);
      owner.register(metricsRoutes);
      owner.register(debugRoutes);

      // Admin control panel routes now restricted to owner
      owner.register(adminSystemRoutes);
      owner.register(adminAlertsRoutes);
      owner.register(adminAuditRoutes);
      owner.register(adminToolsRoutes);
      owner.register(adminAnnouncementsRoutes);
      owner.register(adminDeveloperKeyRoutes);
    });
  });

  return fastify;
}
