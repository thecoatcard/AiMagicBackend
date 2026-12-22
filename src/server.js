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
import { resolveAdminTextModels } from './gateway/adminTextModel.js';
import { getAssignedModel, getApiAssignedModel } from './gateway/modelRouting.js';
import { createGatewayLiveWiring } from './gateway/gatewayLiveWiring.js';
import { authorizeGatewayCapability } from './gateway/capabilityPolicy.js';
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
import { checkMaintenanceMode } from './middleware/systemChecks.js';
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
import { getGatewayTokenLimits, isMaintenanceMode } from './redis/systemConfig.js';
import { serializeRequestForLog } from './logging/requestSerializer.js';
import { buildLoggerOptions } from './logging/loggerOptions.js';
import { composioRoutes } from './routes/composio.js';
import { safeNotFoundHandler, safeRouterErrors } from './logging/routingErrors.js';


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
export function buildServer({ gateway, developerApi, isReady } = {}) {
  mkdirSync('uploads/payments', { recursive: true });
  mkdirSync('uploads/tickets', { recursive: true });

  const fastify = Fastify({
    logger: buildLoggerOptions(),
    routerOptions: safeRouterErrors,
    // 1 MiB default; routes that accept base64 attachments set their own larger bodyLimit
    bodyLimit: 1024 * 1024,
  });

  fastify.setNotFoundHandler(safeNotFoundHandler);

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
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
    exposedHeaders: ['Content-Disposition', 'Content-Length'],
    credentials: true,
  };
  fastify.register(cors, {
    delegator(request, done) {
      const path = corsPath(request);
      if (path === '/api/v1/openapi.json' || path === '/api/v1/openapi.yaml') return done(null, { origin: '*', methods: ['GET', 'HEAD'] });
      if (path === '/api/v1' || path.startsWith('/api/v1/')) return done(null, { origin: false });
      return done(null, appCors);
    },
  });

  fastify.register(swagger, developerOpenApiOptions);

  // Public routes — no auth required
  fastify.register(healthRoutes);
  const coatcardLiveEnabled = config.gatewayLiveEnabled === true && config.gatewayCoatcardLiveEnabled === true;
  const wiredLive = gateway ?? (config.gatewayLiveEnabled ? createGatewayLiveWiring({ getAssignedModel, coatcardLiveEnabled }) : {});
  // Keep the gate consistent for capabilities, admission, and enrollment, including injected wiring.
  const liveGateway = !coatcardLiveEnabled && wiredLive.profiles?.coatcard?.coatcard_live
    ? { ...wiredLive, profiles: { ...wiredLive.profiles,
      coatcard: Object.fromEntries(Object.entries(wiredLive.profiles.coatcard).filter(([name]) => name !== 'coatcard_live')),
    } } : wiredLive;
  let liveRelay;
  const coatcardCanServe = () => coatcardLiveEnabled && liveRelay && !liveRelay.isDraining() && (!isReady || isReady());
  async function checkCoatcardLive(user) {
    try {
      if (!coatcardCanServe()) return false;
      if (user.role !== 'admin' && user.role !== 'owner' && await isMaintenanceMode()) return false;
      const input = { operation: 'coatcard_live', model: 'live_voice', tools: ['maya_chat'] };
      const profile = liveGateway.profiles?.coatcard?.coatcard_live;
      if (profile?.kind !== 'live' || profile.tools?.length !== 1) return false;
      const policy = authorizeGatewayCapability({ ...input, product: 'coatcard' }, liveGateway.profiles);
      if (!policy.allowed || !coatcardCanServe()) return false;
      // Prepare only checks model policy and an eligible credential; it creates no lease, session or provider connection.
      const prepared = await liveGateway.prepareLive({ user: { ...user, product: 'coatcard' }, profile: policy.profile, input });
      return Boolean(prepared?.credentialId && coatcardCanServe());
    } catch {
      return false;
    }
  }
  fastify.register(authRoutes, { checkCoatcardLive });
  fastify.register(developerOpenApiRoutes, { prefix: '/api/v1' });
  const apiGateway = developerApi?.gateway ?? createGatewayWiring({
    getAssignedModel: getApiAssignedModel,
    resolveTextModels: resolveAdminTextModels,
    fastPathFor: () => true,
    providerLog: {
      warn(_message, { requestId }) {
        fastify.log.warn({ requestId }, 'Developer API provider dispatch did not complete');
      },
    },
  });
  fastify.register(developerApiRoutes, {
    prefix: '/api/v1', gateway: apiGateway, lookupKey: developerApi?.lookupKey, isReady,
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
    const httpGateway = gateway ?? (config.gatewayHttpEnabled ? createGatewayWiring({ getAssignedModel, resolveTextModels: resolveAdminTextModels, getTokenLimitOverrides: getGatewayTokenLimits }) : {});
    instance.register(gatewayInferenceRoutes, httpGateway);
    instance.register(gatewayCapabilitiesRoutes, {
      ...(liveGateway.profiles && { profiles: liveGateway.profiles }),
      httpEnabled: typeof httpGateway.prepare === 'function' || typeof httpGateway.prepareStream === 'function' || typeof httpGateway.prepareEmbed === 'function' || typeof httpGateway.prepareSpeak === 'function',
      liveEnabled: typeof liveGateway.prepareLive === 'function' && typeof liveGateway.createUpstream === 'function',
    });
    instance.register(gatewayStatusRoutes);
    instance.register(gatewayUsageRoutes);
    // Live stays unavailable until GATEWAY_LIVE_ENABLED=true or the server supplies prepareLive and createUpstream.
    instance.register(gatewayLiveRoutes, {
      ...liveGateway,
      cleanup: liveGateway.cleanup ?? createLiveCleanup({ prepare: httpGateway.prepare }),
      onRelay(relay) {
        liveRelay = relay;
        liveGateway.onRelay?.(relay);
      },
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
    instance.register(composioRoutes);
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
