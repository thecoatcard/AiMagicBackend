// Owner-reviewed shadow scenarios. All recommendations are inert labels, not commands.
const rate = 'rate';
const nullableRate = 'nullable_rate';
const n = 'number';
const bool = 'boolean';
const watch = 'observe';
const high = (value, ref, floor = 1) => value >= floor && value >= ref * 1.5;
const goodRateDelta = (a, b, delta = .02) => a - b >= delta - Number.EPSILON;

const definitions = [
  [6, 'Structured output', { invalidRate: rate, alternativeInvalidRate: rate }, s =>
    goodRateDelta(s.invalidRate, s.alternativeInvalidRate) ? 'prefer_validated_json_candidate' : watch],
  [7, 'Large document class', { largeTimeoutRate: rate, plainTimeoutRate: rate, alternativeLargeTimeoutRate: rate }, s =>
    goodRateDelta(s.largeTimeoutRate, s.plainTimeoutRate) && goodRateDelta(s.largeTimeoutRate, s.alternativeLargeTimeoutRate) ? 'trial_large_document_candidate' : watch],
  [8, 'Model recovery', { cooldownElapsed: bool, probeSuccessRate: rate, baselineSuccessRate: rate, probeP95Ms: n, baselineP95Ms: n }, s =>
    s.cooldownElapsed && s.baselineP95Ms > 0 && s.probeSuccessRate >= s.baselineSuccessRate - .01 && s.probeP95Ms <= s.baselineP95Ms * 1.2 ? 'review_model_restoration' : watch],
  [9, 'Imported model', { syntheticSuccessRate: rate, incumbentSuccessRate: rate, syntheticP95Ms: n, incumbentP95Ms: n }, s =>
    s.incumbentP95Ms > 0 && s.syntheticSuccessRate >= s.incumbentSuccessRate && s.syntheticP95Ms <= s.incumbentP95Ms * 1.2 ? 'consider_shadow_trial' : watch],
  [10, 'Shared pool pressure', { flowLeaseWaitP95Ms: n, webLeaseWaitP95Ms: n, baselineLeaseWaitP95Ms: n, providerP95Ms: n, baselineProviderP95Ms: n }, s =>
    s.baselineProviderP95Ms > 0 && high(s.flowLeaseWaitP95Ms, s.baselineLeaseWaitP95Ms, 100) &&
      high(s.webLeaseWaitP95Ms, s.baselineLeaseWaitP95Ms, 100) && s.providerP95Ms <= s.baselineProviderP95Ms * 1.2 ? 'investigate_lease_contention' : watch],
  [11, 'Key capacity', { cooldownRate: rate, baselineCooldownRate: rate, invalidKeyRate: rate, baselineInvalidKeyRate: rate }, s =>
    goodRateDelta(s.invalidKeyRate, s.baselineInvalidKeyRate, .01) ? 'review_pool_health' :
      goodRateDelta(s.cooldownRate, s.baselineCooldownRate) ? 'review_provider_quota' : watch],
  [12, 'Fallback headroom', { exhaustedRate: rate, baselineExhaustedRate: rate, repeatedPeak: bool }, s =>
    s.repeatedPeak && (s.exhaustedRate >= .1 || goodRateDelta(s.exhaustedRate, s.baselineExhaustedRate)) ? 'review_fallback_capacity' : watch],
  [13, 'Queue backlog', { queueAgeMs: n, baselineQueueAgeMs: n, providerLimitRate: rate, baselineProviderLimitRate: rate, workerUtilization: nullableRate }, s =>
    high(s.queueAgeMs, s.baselineQueueAgeMs, 1000) ? (goodRateDelta(s.providerLimitRate, s.baselineProviderLimitRate) ?
      'review_backpressure' : typeof s.workerUtilization === 'number' && s.workerUtilization >= .9
        ? 'consider_bounded_concurrency_trial' : watch) : watch],
  [14, 'Aging batch work', { oldestLargeJobMs: n, oldestShortJobMs: n, largeJobsWaiting: n }, s =>
    s.largeJobsWaiting >= 5 && high(s.oldestLargeJobMs, s.oldestShortJobMs, 60_000) ? 'review_age_based_priority' : watch],
  [15, 'Retry usefulness', { finalRetrySuccessRate: rate, baselineFinalRetrySuccessRate: rate, retryShare: rate }, s =>
    s.retryShare >= .1 && goodRateDelta(s.baselineFinalRetrySuccessRate, s.finalRetrySuccessRate, .1) ? 'review_retry_budget' : watch],
  [16, 'Persistence congestion', { pending: n, baselinePending: n, storageP95Ms: n, baselineStorageP95Ms: n }, s =>
    high(s.pending, s.baselinePending, 10) && high(s.storageP95Ms, s.baselineStorageP95Ms, 100) ? 'investigate_storage_bottleneck' : watch],
  [17, 'Dead-letter clustering', { failedEntries: n, dominantValidationShare: rate }, s =>
    s.failedEntries >= 10 && s.dominantValidationShare >= .8 ? 'inspect_validation_cluster' : watch],
  [18, 'Unresolved request cluster', { cohortUnresolvedRate: rate, baselineUnresolvedRate: rate, recentRelease: bool }, s =>
    s.recentRelease && goodRateDelta(s.cohortUnresolvedRate, s.baselineUnresolvedRate) ? 'investigate_recent_release_cohort' : watch],
  [19, 'Usage freshness', { logicalRequests: n, baselineLogicalRequests: n, dashboardRequests: n, baselineDashboardRequests: n, persistLagMs: n, baselinePersistLagMs: n }, s =>
    s.logicalRequests > s.baselineLogicalRequests && s.dashboardRequests < s.baselineDashboardRequests && high(s.persistLagMs, s.baselinePersistLagMs, 1000)
      ? 'flag_delayed_reporting' : watch],
  [20, 'Live failures by stage', { enrollmentSuccessRate: rate, upstreamOpenFailureRate: rate, baselineUpstreamOpenFailureRate: rate }, s =>
    s.enrollmentSuccessRate >= .95 && goodRateDelta(s.upstreamOpenFailureRate, s.baselineUpstreamOpenFailureRate) ? 'investigate_live_upstream' : watch],
  [21, 'Long dictation limits', { longLimitRate: rate, shortLimitRate: rate }, s =>
    goodRateDelta(s.longLimitRate, s.shortLimitRate, .05) ? 'review_long_session_limits' : watch],
  [22, 'Client speech playback', { serverSpeechSuccessRate: rate, clientPlaybackFailureRate: rate, baselineClientPlaybackFailureRate: rate }, s =>
    s.serverSpeechSuccessRate >= .95 && goodRateDelta(s.clientPlaybackFailureRate, s.baselineClientPlaybackFailureRate) ? 'investigate_client_playback' : watch],
  [23, 'Connector reliability', { toolkitsWithTimeoutSpike: n, toolkitsWithValidationSpike: n, toolkitsObserved: n }, s =>
    s.toolkitsObserved >= 2 && s.toolkitsWithTimeoutSpike >= 2 ? 'investigate_shared_connector' :
      s.toolkitsObserved >= 2 && s.toolkitsWithValidationSpike === 1 ? 'review_toolkit_schema' : watch],
  [24, 'Connection completion', { startRate: rate, baselineStartRate: rate, completionRate: rate, baselineCompletionRate: rate }, s =>
    s.startRate >= s.baselineStartRate - .01 && goodRateDelta(s.baselineCompletionRate, s.completionRate, .05) ? 'test_post_connect_status' : watch],
  [25, 'Incident correlation', { overlappingAlertCount: n, affectedSignalTypes: n, commonStartWindow: bool }, s =>
    s.commonStartWindow && s.overlappingAlertCount >= 3 && s.affectedSignalTypes >= 2 ? 'group_as_suspected_incident' : watch],
  [26, 'Regression impact', { affectedRequests: n, baselineFailureRate: rate, cohortFailureRate: rate }, s =>
    s.affectedRequests * (s.cohortFailureRate - s.baselineFailureRate) >= 20 ? 'raise_review_priority' : watch],
  [27, 'Cohort regression', { cohortP95Ms: n, baselineCohortP95Ms: n, portfolioP95Ms: n, baselinePortfolioP95Ms: n }, s =>
    s.baselinePortfolioP95Ms > 0 && high(s.cohortP95Ms, s.baselineCohortP95Ms, 100) && s.portfolioP95Ms <= s.baselinePortfolioP95Ms * 1.2
      ? 'surface_cohort_regression' : watch],
  [28, 'Canary guard', { baselineMedianMs: n, canaryMedianMs: n, baselineEmptyRate: rate, canaryEmptyRate: rate }, s =>
    s.canaryMedianMs < s.baselineMedianMs && goodRateDelta(s.canaryEmptyRate, s.baselineEmptyRate, .01) ? 'recommend_holding_canary' : watch],
  [29, 'Regression test priority', { unresolvedIncidents: n, dictationIncidents: n, connectorStatusIncidents: n }, s => {
    const scores = [['prioritize_stream_tests', s.unresolvedIncidents], ['prioritize_dictation_tests', s.dictationIncidents],
      ['prioritize_connector_tests', s.connectorStatusIncidents]].sort((a, b) => b[1] - a[1]);
    return scores[0][1] >= 5 && scores[0][1] > scores[1][1] ? scores[0][0] : watch;
  }],
  [30, 'Dependency isolation', { redisUnavailableRate: rate, mongoUnavailableRate: rate, upstreamUnavailableRate: rate }, s =>
    s.redisUnavailableRate >= .1 && s.mongoUnavailableRate < .05 && s.upstreamUnavailableRate < .05 ? 'investigate_redis_dependency' : watch],
  [31, 'Peak capacity', { repeatedPeakDays: n, peakQueueP95Ms: n, baselineQueueP95Ms: n, poolUtilization: rate }, s =>
    s.repeatedPeakDays >= 3 && high(s.peakQueueP95Ms, s.baselineQueueP95Ms, 1000) && s.poolUtilization >= .8 ? 'review_peak_capacity' : watch],
  [32, 'Cost per successful reply', { candidateUnitCost: n, incumbentUnitCost: n, candidateSuccessRate: rate, incumbentSuccessRate: rate, candidateP95Ms: n, latencyTargetMs: n }, s =>
    s.incumbentUnitCost > 0 && s.latencyTargetMs > 0 && s.candidateUnitCost <= s.incumbentUnitCost * .9 && s.candidateSuccessRate >= s.incumbentSuccessRate - .01 &&
      s.candidateP95Ms <= s.latencyTargetMs ? 'review_lower_cost_candidate' : watch],
  [33, 'Retrieval efficiency', { embeddingCalls: n, baselineEmbeddingCalls: n, retrievalHits: n, baselineRetrievalHits: n }, s =>
    high(s.embeddingCalls, s.baselineEmbeddingCalls, 30) && s.retrievalHits <= s.baselineRetrievalHits ? 'inspect_retrieval_efficiency' : watch],
  [34, 'Quota UX', { denialRate: rate, baselineDenialRate: rate, overallUtilization: rate }, s =>
    s.overallUtilization < .5 && goodRateDelta(s.denialRate, s.baselineDenialRate) ? 'inspect_quota_scope_and_estimates' : watch],
  [35, 'Outcome coverage', { unknownRate: rate, reportedFailureRate: rate }, s =>
    s.unknownRate >= .1 && s.reportedFailureRate <= .01 ? 'flag_incomplete_coverage' : watch],
  [36, 'Support trend', { voiceSetupTickets: n, baselineVoiceSetupTickets: n, enrollmentFailureRate: rate, baselineEnrollmentFailureRate: rate }, s =>
    high(s.voiceSetupTickets, s.baselineVoiceSetupTickets, 5) && goodRateDelta(s.enrollmentFailureRate, s.baselineEnrollmentFailureRate) ? 'review_voice_setup_flow' : watch],
];
const cases = new Map(definitions.map(entry => [entry[0], entry]));

export function listOpsShadowCases() {
  return definitions.map(([id, label, schema]) => ({ id, label, fields: { ...schema } }));
}

const valid = (value, type) => type === bool ? typeof value === 'boolean' :
  type === nullableRate ? (value === null || valid(value, rate)) :
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= (type === rate ? 1 : Number.MAX_SAFE_INTEGER);

export function evaluateOpsShadow(input, { now = Date.now } = {}) {
  const c = cases.get(input?.id);
  if (!c) return { status: 'invalid_case' };
  const [id, , schema, baseline] = c;
  const ts = now();
  if (Object.keys(input).some(key => !['id', 'samples', 'observedAt', 'stats'].includes(key)) ||
      !Number.isSafeInteger(input.samples) || input.samples < 0 || !Number.isSafeInteger(input.observedAt) ||
      input.observedAt > ts || !input.stats || typeof input.stats !== 'object' || Array.isArray(input.stats) ||
      Object.keys(input.stats).some(key => !Object.hasOwn(schema, key))) return { id, status: 'invalid_input' };
  const minEvidence = id === 25 ? 3 : 30; // Exact alert overlap is not a statistical rate.
  if (input.samples < minEvidence || ts - input.observedAt > 15 * 60_000 || !Object.keys(schema).every(key =>
    Object.hasOwn(input.stats, key) && valid(input.stats[key], schema[key]))) return { id, status: 'insufficient_evidence' };
  const stats = Object.fromEntries(Object.keys(schema).map(key => [key, input.stats[key]]));
  const advice = baseline(stats);
  return { id, status: 'evaluated', baseline: advice,
    options: advice === watch ? [watch] : [watch, advice], stats, samples: input.samples };
}

// A caller may inject the Decisions transport in an isolated replay. It is never
// invoked on insufficient data and its result can only endorse a fixed recommendation.
export function coverageShadowSnapshot({ total_requests, unresolved, failed }, observedAt) {
  if (![total_requests, unresolved, failed].every(count => Number.isSafeInteger(count) && count >= 0) ||
      !total_requests || failed > total_requests - unresolved) return null;
  return { id: 35, observedAt, samples: total_requests, stats: {
    unknownRate: unresolved / total_requests, reportedFailureRate: failed / total_requests,
  } };
}

export async function compareOpsShadow(input, { decide, now = Date.now } = {}) {
  const result = evaluateOpsShadow(input, { now });
  if (result.status !== 'evaluated' || result.options.length < 2 || typeof decide !== 'function') return result;
  try {
    const criteria = Object.fromEntries(result.options.map(id => [id, id.replaceAll('_', ' ')]));
    const answer = await decide({ model: 'gemini-decision-2',
      input: JSON.stringify({ caseId: result.id, samples: result.samples, stats: result.stats }),
      questions: { recommendation: { type: 'choice', criteria, instructions:
        'Choose a cautious review recommendation using only the supplied aggregate statistics. This does not authorize any action.' } } });
    if (answer?.type !== 'choice' || !Object.hasOwn(criteria, answer.choice) ||
        !Number.isFinite(answer.confidence) || answer.confidence < .55 || answer.confidence > 1) return result;
    return { ...result, decision: answer.choice, confidence: answer.confidence };
  } catch { return result; }
}
