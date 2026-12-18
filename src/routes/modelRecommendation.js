import { requireOwner } from '../auth/roles.js';
import { acquireGatewayCredential, getActiveCredentialMaterial, releaseGatewayCredential } from '../db/credentials.js';
import { modelRouting } from '../gateway/modelRouting.js';
import { config } from '../config.js';
import { credentialProductForPool, SHARED_PROVIDER_PRODUCTS } from '../gateway/sharedPoolProducts.js';
import { DECISION_MODEL } from '../gateway/modelDecisionRouting.js';
import { routingShadow } from '../gateway/routingShadow.js';
import { listOpsShadowCases } from '../gateway/opsShadowPlaybook.js';
import { reviewOpsShadow } from '../gateway/opsShadowReview.js';
import { benchmarkToSnapshot, checkBenchmarkModels } from '../gateway/importedModelBenchmark.js';
import { sharedPoolShadow } from '../gateway/sharedPoolShadow.js';
import { keyCapacityShadow } from '../gateway/keyCapacityShadow.js';
import { fallbackHeadroomShadow } from '../gateway/fallbackHeadroomShadow.js';
import { batchBacklogShadow } from '../gateway/batchBacklogShadow.js';
import { readBatchAgingSnapshot } from '../gateway/batchAgingShadow.js';
import { batchRetryShadow } from '../gateway/batchRetryShadow.js';
import { persistPressureShadow } from '../gateway/persistPressureShadow.js';
import { deadLetterShadow } from '../gateway/deadLetterShadow.js';
import { readReleaseCohortSnapshot, validateReleaseCohortQuery, readRegressionImpactSnapshot, validateRegressionImpactQuery } from '../gateway/releaseCohortShadow.js';
import { usageFreshnessShadow } from '../gateway/usageFreshnessShadow.js';
import { liveStageShadow } from '../gateway/liveStageShadow.js';
import { dictationLimitShadow } from '../gateway/dictationLimitShadow.js';
import { composioReliabilityShadow } from '../gateway/composioReliabilityShadow.js';
import { composioConnectShadow } from '../gateway/composioConnectShadow.js';
import { incidentCorrelationShadow } from '../gateway/incidentCorrelationShadow.js';
import { readBuildLatencySnapshot, validateBuildLatencyQuery } from '../gateway/buildLatencyShadow.js';
import { canaryReviewSnapshot } from '../gateway/canaryReviewShadow.js';
import { testPrioritySnapshot } from '../gateway/testPriorityShadow.js';
import { dependencyIsolationShadow } from '../gateway/dependencyIsolationShadow.js';
import { peakCapacityShadow } from '../gateway/peakCapacityShadow.js';
import { normalizeCostReview } from '../gateway/costReviewShadow.js';
import { retrievalEfficiencyShadow } from '../gateway/retrievalEfficiencyShadow.js';
import { quotaUxReviewSnapshot } from '../gateway/quotaUxReviewShadow.js';
import { supportTrendSnapshot, supportTrendWindows } from '../gateway/supportTrendShadow.js';
import { getQueue } from '../queue/index.js';
import { settleHealthProbes } from './health.js';
import { requestGeminiDecision } from '../services/gemini.js';

// Only owner-approved task and catalog metadata reach the Decisions API.
export async function recommendTaskModel(route, candidates, {
  acquire = acquireGatewayCredential, material = getActiveCredentialMaterial,
  release = releaseGatewayCredential, decide = requestGeminiDecision,
  poolMode = () => config.gatewaySharedPoolMode,
} = {}) {
  const options = candidates.filter(candidate => candidate.kinds.includes(route.kind));
  if (options.length <= 1) return options[0]?.id ?? null;
  if (options.length > 255) throw new Error('Too many decision options');
  const choices = new Map(options.map((model, index) => ['option_' + index, model]));
  const lease = await acquire({ product: credentialProductForPool(route.product, poolMode()), ttlMs: 20_000 });
  if (!lease) throw new Error('Decision unavailable');
  try {
    const key = await material(lease.credentialId, { lease });
    if (!key) throw new Error('Decision unavailable');
    const { status, data } = await decide(key, {
      model: DECISION_MODEL,
      input: JSON.stringify({ product: route.product, operation: route.operation, kind: route.kind }),
      questions: { model: { type: 'choice',
        instructions: 'Choose a model suitable for this task. Prioritize low latency for cleanup, commands, chat and live speech. For solving and complex answers, prioritize reasoning quality. Prefer stable models when comparable.',
        criteria: Object.fromEntries(Array.from(choices, ([name, model]) => [name, model.id + ' (' + model.display_name + ')'])),
      } },
    });
    const answer = data?.answers?.model;
    if (status !== 200 || answer?.type !== 'choice' || !choices.has(answer.choice)) throw new Error('Decision unavailable');
    return choices.get(answer.choice).id;
  } finally { await release(lease); }
}

async function requireShadowOwner(request, reply) {
  if (request.user?.impersonated || request.user?.supportSession) {
    return reply.code(403).send({ error: 'Forbidden: Owner only', code: 'FORBIDDEN' });
  }
  return requireOwner(request, reply);
}

async function readBatchQueueState() {
  const q = getQueue();
  const [counts, paused] = await Promise.all([q.getJobCounts('waiting', 'active'), q.isPaused()]);
  // Counts are fleet-wide, not scoped to this process's worker configuration.
  return { counts, paused };
}

export async function modelRecommendationRoutes(app, { routing = modelRouting, recommend = recommendTaskModel,
  shadow = routingShadow, shadowEnabled = config.gatewayDecisionShadowEnabled, review = reviewOpsShadow, poolShadow = sharedPoolShadow,
  keyShadow = keyCapacityShadow, headroom = fallbackHeadroomShadow, poolMode = () => config.gatewaySharedPoolMode,
  batchShadow = batchBacklogShadow, readBatchQueue = readBatchQueueState,
  readBatchAging = () => readBatchAgingSnapshot(getQueue()), retryShadow = batchRetryShadow,
  persistPressure = persistPressureShadow, deadShadow = deadLetterShadow,
  readReleaseCohort = readReleaseCohortSnapshot, validateRelease = validateReleaseCohortQuery,
  readRegressionImpact = readRegressionImpactSnapshot, validateImpact = validateRegressionImpactQuery,
  readBuildLatency = readBuildLatencySnapshot, validateBuild = validateBuildLatencyQuery, canarySnapshot = canaryReviewSnapshot,
  prioritySnapshot = testPrioritySnapshot, dependencyShadow = dependencyIsolationShadow, peakShadow = peakCapacityShadow, costSnapshot = normalizeCostReview, retrievalEfficiency = retrievalEfficiencyShadow, quotaSnapshot = quotaUxReviewSnapshot,
  supportSnapshot = supportTrendSnapshot, supportWindows = supportTrendWindows,
  usageFreshness = usageFreshnessShadow, liveStage = liveStageShadow, dictationLimits = dictationLimitShadow, composioReliability = composioReliabilityShadow, composioConnect = composioConnectShadow, incidentCorrelation = incidentCorrelationShadow } = {}) {
  app.get('/v1/models/gateway-routing/shadow', { preHandler: requireShadowOwner }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { enabled: shadowEnabled, reports: shadowEnabled ? shadow.reports() : [] };
  });
  app.get('/v1/models/gateway-routing/shadow/cases', { preHandler: requireShadowOwner }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { mode: 'shadow_only', cases: listOpsShadowCases() };
  });
  app.post('/v1/models/gateway-routing/shadow/evaluate', { preHandler: requireShadowOwner, bodyLimit: 4096 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const result = await review(request.body, { compare: shadowEnabled && request.query?.compare === 'true' });
    if (result.status === 'invalid_case' || result.status === 'invalid_input') return reply.code(400).send({ error: 'Invalid shadow snapshot' });
    return { mode: 'shadow_only', ...result };
  });
  app.get('/v1/models/gateway-routing/shadow/incident-correlation', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'overlapping_admin_alert_dispatch_types_not_confirmed_deliveries' };
    const snapshot = shadowEnabled ? incidentCorrelation.snapshot() : null;
    if (!snapshot) return { ...metadata, id: 25, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/composio-connect', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'mature_matched_composio_authorization_receipts' };
    const snapshot = shadowEnabled ? composioConnect.snapshot() : null;
    if (!snapshot) return { ...metadata, id: 24, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/composio-reliability', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'known_toolkit_confirmed_schema_lookup_signals' };
    const snapshot = shadowEnabled ? composioReliability.snapshot() : null;
    if (!snapshot) return { ...metadata, id: 23, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/dictation-limits', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const product = request.query?.product;
    if (product !== 'flow' && product !== 'dictation') return reply.code(400).send({ error: 'Invalid dictation product' });
    const metadata = { mode: 'shadow_only', product, basis: 'confirmed_pcm_duration_and_idle_or_duration_cutoff' };
    const snapshot = shadowEnabled ? dictationLimits.snapshot(product) : null;
    if (!snapshot) return { ...metadata, id: 21, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/live-setup', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'coatcard_eligible_enrollment_and_live_setup' };
    const snapshot = shadowEnabled ? liveStage.snapshot() : null;
    if (!snapshot) return { ...metadata, id: 20, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/usage-freshness', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'fast_path_confirmed_enqueues_and_persisted_usage' };
    const snapshot = shadowEnabled ? usageFreshness.snapshot() : null;
    if (!snapshot) return { ...metadata, id: 19, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/support-trend', { preHandler: requireShadowOwner }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { mode: 'shadow_only', window: supportWindows(), category: 'voice_setup' };
  });
  app.post('/v1/models/gateway-routing/shadow/support-trend', { preHandler: requireShadowOwner, bodyLimit: 2048 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const measured = shadowEnabled ? liveStage.enrollmentWindows() : null;
    const snapshot = supportSnapshot(request.body, measured);
    if (!snapshot) return reply.code(400).send({ error: 'Provide aggregate voice-setup ticket counts for the two completed windows' });
    return { mode: 'shadow_only', basis: 'owner_tagged_ticket_counts_and_measured_coatcard_enrollment',
      ...await review(snapshot, { compare: shadowEnabled && request.query?.compare === 'true' }) };
  });
  app.post('/v1/models/gateway-routing/shadow/quota-ux-review', { preHandler: requireShadowOwner, bodyLimit: 4096 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const snapshot = quotaSnapshot(request.body);
    if (!snapshot) return reply.code(400).send({ error: 'Provide comparable normalized quota observations' });
    return { mode: 'shadow_only', basis: 'owner_submitted_matching_quota_accounting_windows',
      ...await review(snapshot, { compare: shadowEnabled && request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/retrieval-efficiency', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'hivemind_logical_retrieval_embed_requests_and_confirmed_context_hits' };
    const snapshot = shadowEnabled ? retrievalEfficiency.snapshot() : null;
    if (!snapshot) return { ...metadata, id: 33, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.post('/v1/models/gateway-routing/shadow/cost-review', { preHandler: requireShadowOwner, bodyLimit: 120000 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const snapshot = costSnapshot(request.body);
    if (!snapshot) return reply.code(400).send({ error: 'Provide matched pricing receipts in a single currency' });
    return { mode: 'shadow_only', basis: 'owner_submitted_cost_microunits_per_success_not_provider_billing',
      currency: request.body.currency, ...await review(snapshot, { compare: shadowEnabled && request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/peak-capacity', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'matched_utc_hour_batch_wait_and_platform_lease_sample_ratios' };
    const snapshot = shadowEnabled ? peakShadow.snapshot() : null;
    if (!snapshot) return { ...metadata, id: 31, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/dependency-isolation', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'existing_deep_probes_and_confirmed_primary_provider_replies' };
    const snapshot = shadowEnabled ? dependencyShadow.snapshot() : null;
    if (!snapshot) return { ...metadata, id: 30, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.post('/v1/models/gateway-routing/shadow/test-priority', { preHandler: requireShadowOwner, bodyLimit: 49152 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const snapshot = prioritySnapshot(request.body);
    if (!snapshot) return reply.code(400).send({ error: 'Provide a normalized incident summary' });
    return { mode: 'shadow_only', basis: 'owner_submitted_confirmed_anonymous_incident_receipts',
      ...await review(snapshot, { compare: shadowEnabled && request.query?.compare === 'true' }) };
  });
  app.post('/v1/models/gateway-routing/shadow/canary-review', { preHandler: requireShadowOwner, bodyLimit: 65536 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const snapshot = canarySnapshot(request.body);
    if (!snapshot) return reply.code(400).send({ error: 'Provide a matched shadow benchmark report' });
    return { mode: 'shadow_only', basis: 'owner_submitted_paired_shadow_receipts_not_live_canary',
      ...await review(snapshot, { compare: shadowEnabled && request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/build-latency', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'measured_successful_coatcard_live_latency_by_reported_build' };
    if (!shadowEnabled) return { ...metadata, id: 27, status: 'insufficient_evidence' };
    const scope = validateBuild(request.query);
    if (scope.status === 'invalid') return reply.code(400).send({ error: 'Provide two distinct Coatcard package versions' });
    const [probe] = await settleHealthProbes([() => readBuildLatency(scope)], 1200);
    if (probe.status !== 'fulfilled' || !probe.value) return { ...metadata, id: 27, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(probe.value, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/regression-impact', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'recorded_comparable_final_outcomes_not_total_user_impact' };
    if (!shadowEnabled) return { ...metadata, id: 26, status: 'insufficient_evidence' };
    const scope = validateImpact(request.query);
    if (scope.status === 'invalid') return reply.code(400).send({ error: 'Provide a supported product and operation' });
    const [probe] = await settleHealthProbes([() => readRegressionImpact(scope)], 1200);
    if (probe.status !== 'fulfilled' || !probe.value) return { ...metadata, id: 26, status: 'insufficient_evidence' };
    const { affectedRequests, baselineFailureRate, cohortFailureRate } = probe.value.stats;
    return { ...metadata, estimatedExcessFailures: Math.max(0, Math.round(affectedRequests * (cohortFailureRate - baselineFailureRate))),
      ...await review(probe.value, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/release-outcomes', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'recorded_final_usage_events_owner_supplied_release_time' };
    if (!shadowEnabled) return { ...metadata, id: 18, status: 'insufficient_evidence' };
    const scope = validateRelease(request.query);
    if (scope.status === 'invalid') return reply.code(400).send({ error: 'Provide a supported product and operation and a UTC release_at timestamp' });
    if (scope.status !== 'ready') return { ...metadata, id: 18, status: 'insufficient_evidence' };
    const [probe] = await settleHealthProbes([() => readReleaseCohort(scope)], 1200);
    if (probe.status !== 'fulfilled' || !probe.value) return { ...metadata, id: 18, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(probe.value, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/dead-letter-clusters', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'confirmed_dead_letter_moves_by_validation_category' };
    const snapshot = shadowEnabled ? deadShadow.snapshot() : null;
    if (!snapshot) return { ...metadata, id: 17, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/persist-pressure', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'redis_pending_and_mongo_write_latency' };
    const snapshot = shadowEnabled ? persistPressure.snapshot() : null;
    if (!snapshot) return { ...metadata, id: 16, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/batch-retries', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'final_bullmq_retry_known_worker_outcomes' };
    const snapshot = shadowEnabled ? retryShadow.snapshot() : null;
    if (!snapshot) return { ...metadata, id: 15, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/batch-aging', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'still_waiting_jobs_by_original_batch_size' };
    if (!shadowEnabled) return { ...metadata, id: 14, status: 'insufficient_evidence' };
    const [probe] = await settleHealthProbes([readBatchAging], 1200);
    if (probe.status !== 'fulfilled' || !probe.value) return { ...metadata, id: 14, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(probe.value, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/batch-backlog', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const metadata = { mode: 'shadow_only', basis: 'batch_first_start_wait_and_primary_provider_status' };
    if (!shadowEnabled) return { ...metadata, id: 13, status: 'insufficient_evidence' };
    const [queue] = await settleHealthProbes([readBatchQueue], 1200);
    const snapshot = queue.status === 'fulfilled' && queue.value ? batchShadow.snapshot(queue.value) : null;
    if (!snapshot) return { ...metadata, id: 13, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/fallback-headroom', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const product = request.query?.product;
    if (!SHARED_PROVIDER_PRODUCTS.includes(product) && product !== 'coatcard') return reply.code(400).send({ error: 'Invalid product' });
    const snapshot = shadowEnabled ? headroom.snapshot(product) : null;
    const metadata = { mode: 'shadow_only', product, basis: 'eligible_retry_candidates_utc_hour' };
    if (!snapshot) return { ...metadata, id: 12, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/key-capacity', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const product = request.query?.product;
    if (!SHARED_PROVIDER_PRODUCTS.includes(product) && product !== 'coatcard') return reply.code(400).send({ error: 'Invalid product' });
    const pool = credentialProductForPool(product, poolMode());
    const snapshot = shadowEnabled ? keyShadow.snapshot(pool) : null;
    const metadata = { mode: 'shadow_only', pool, basis: 'primary_provider_attempts_not_unique_keys' };
    if (!snapshot) return { ...metadata, id: 11, status: 'insufficient_evidence' };
    return { ...metadata, ...await review(snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.get('/v1/models/gateway-routing/shadow/pool-pressure', { preHandler: requireShadowOwner }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const evidence = shadowEnabled ? poolShadow.snapshot() : null;
    if (!evidence) return { id: 10, mode: 'shadow_only', status: 'insufficient_evidence' };
    if (!evidence.evidence) return { id: 10, mode: 'shadow_only', status: 'insufficient_evidence', reason: evidence.reason };
    return { mode: 'shadow_only', ...await review(evidence.snapshot, { compare: request.query?.compare === 'true' }) };
  });
  app.post('/v1/models/gateway-routing/shadow/benchmark-report', { preHandler: requireShadowOwner, bodyLimit: 16_384 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 4 ||
        !['product', 'operation', 'candidate'].every(field => typeof body[field] === 'string' && body[field].length <= 128) || !body.report) {
      return reply.code(400).send({ error: 'Invalid synthetic benchmark report' });
    }
    try {
      const models = checkBenchmarkModels(await routing.getRouting(), body);
      const snapshot = models ? benchmarkToSnapshot(body.report, models) : null;
      if (!snapshot) return reply.code(400).send({ error: 'Benchmark fixtures or model pair do not match this route' });
      const result = await review(snapshot, { compare: shadowEnabled && request.query?.compare === 'true' });
      return { mode: 'shadow_only', ...models, ...result };
    } catch {
      return reply.code(503).send({ error: 'Benchmark evaluation unavailable' });
    }
  });
  app.post('/v1/models/gateway-routing/recommend', { preHandler: requireOwner, bodyLimit: 1024 }, async (request, reply) => {
    const body = request.body;
    if (!body || Object.keys(body).length !== 2 || typeof body.product !== 'string' || typeof body.operation !== 'string') {
      return reply.code(400).send({ error: 'Provide product and operation' });
    }
    try {
      const { imported, routes } = await routing.getRouting();
      const route = routes.find(r => r.product === body.product && r.operation === body.operation);
      if (!route) return reply.code(400).send({ error: 'Unknown gateway task' });
      return { model: await recommend(route, imported) };
    } catch {
      return reply.code(503).send({ error: 'Model recommendation unavailable' });
    }
  });
}
