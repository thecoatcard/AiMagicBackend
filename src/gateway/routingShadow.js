import { requestShadowDecision } from './shadowDecisionTransport.js';
import { DECISION_MODEL } from './modelDecisionRouting.js';
import { createRoutingShadowStats, shadowRoutingBaseline } from './routingShadowStats.js';
import { compareStructuredCohort } from './structuredOutputShadow.js';
import { compareLargeDocumentCohort } from './largeDocumentShadow.js';
import { compareRecoveredModels, recoveryPairCurrent } from './modelRecoveryShadow.js';

const INTERVAL = 5 * 60_000;
const MAX_REPORTS = 100;
const coolingChoices = Object.freeze({ investigate_model_limits: 'Several credentials are cooling for this model',
  investigate_key_limits: 'The same credential is cooling for several models', unclear: 'Not enough evidence to isolate either' });

const documentChoices = Object.freeze({ observe: 'Collect more observations before changing the recommendation',
  trial_large_document_candidate: 'Recommend reviewing the eligible alternative for large PDF requests only' });

const recoveryChoices = Object.freeze({ observe: 'Keep observing the eligible model',
  review_model_restoration: 'Recommend owner review of the recently recovered model, without changing routing' });

const structuredChoices = Object.freeze({ observe: 'Keep the current recommendation under observation',
  prefer_validated_json_candidate: 'Recommend reviewing the eligible alternative with fewer invalid JSON outputs' });

function typedChoice(answer, options) {
  return answer?.type === 'choice' && Object.hasOwn(options, answer.choice) && Number.isFinite(answer.confidence) &&
    answer.confidence >= 0.55 && answer.confidence <= 1 ? answer.choice : null;
}

export function createRoutingShadow({
  stats = createRoutingShadowStats(), now = Date.now,
  decide = requestShadowDecision,
} = {}) {
  const reports = new Map();
  const lastCall = new Map();
  let pending = null, nextCallAt = 0;
  function publish(key, report) {
    reports.delete(key);
    reports.set(key, report);
    while (reports.size > MAX_REPORTS) reports.delete(reports.keys().next().value);
  }

  function compare(route, { candidates, actualModel, attemptKind, shape, observedCooling, documentClass, recovery }) {
    const rows = stats.snapshot(route, candidates, attemptKind, shape);
    const baseline = shadowRoutingBaseline(route, rows);
    const structuredRows = (shape & 4) && !candidates.includes(actualModel)
      ? [...rows, ...stats.snapshot(route, [actualModel], attemptKind, shape)] : rows;
    const structured = shape & 4 ? compareStructuredCohort(structuredRows, actualModel, now) : null;
    const canReviewStructured = structured?.options?.includes('prefer_validated_json_candidate');
    const structuredKey = canReviewStructured ? JSON.stringify([structured.actual.model, structured.alternative.model]) : null;
    const large = documentClass === 'large_pdf';
    const documentReport = large ? compareLargeDocumentCohort(
      rows.find(row => row.model === actualModel) ?? stats.snapshot(route, [actualModel], attemptKind, shape)[0],
      stats.snapshot(route, [actualModel], attemptKind, shape & ~16)[0], rows, now) : null;
    const canReviewDocument = documentReport?.options?.includes('trial_large_document_candidate');
    const documentKey = canReviewDocument ? JSON.stringify([documentReport.largePdf.model, documentReport.alternative.model]) : null;
    const recoveryReport = recovery ? compareRecoveredModels({ pair: recovery, now, rows: stats.snapshot(route,
      [recovery.candidate, recovery.incumbent], attemptKind, shape, recovery.session) }) : null;
    const canReviewRecovery = recoveryReport?.options?.includes('review_model_restoration');
    const recoveryKey = canReviewRecovery ? recovery.session : null;
    const cohort = { product: route.product, operation: route.operation, kind: route.kind, attempt: attemptKind, shape,
      ...(large && { documentClass: 'large_pdf' }) };
    const key = JSON.stringify(cohort);
    const currentReport = reports.get(key);
    const providerResult = currentReport?.expiresAt > now() && currentReport?.candidateSet === JSON.stringify(candidates)
      ? { recommendation: currentReport.recommendation, confidence: currentReport.confidence,
        ...(observedCooling && currentReport.cooling && { cooldownAdvice: currentReport.cooldownAdvice }),
        ...(structuredKey && currentReport.structuredKey === structuredKey && { structuredAdvice: currentReport.structuredAdvice }),
        ...(documentKey && currentReport.documentKey === documentKey && { documentAdvice: currentReport.documentAdvice }),
        ...(recoveryKey && currentReport.recoveryKey === recoveryKey && { recoveryAdvice: currentReport.recoveryAdvice }) } : {};
    const cooling = observedCooling && {
      modelCoolingKeyCount: observedCooling.modelCoolingKeyCount,
      keyCoolingModelCount: observedCooling.keyCoolingModelCount,
    };
    // Assignment and live actions are not outputs. These comparisons are advisory only.
    const report = {
      ...cohort, observedAt: now(), actualModel, baseline: baseline?.[0] ?? null,
      evidence: baseline ? 'comparable' : 'insufficient', observations: rows,
      ...(structured && { structuredOutput: structured }), structuredKey,
      ...(documentReport && { largeDocument: documentReport }), documentKey,
      ...(recoveryReport && { modelRecovery: recoveryReport }), recoveryKey, recoveryPair: recovery,
      candidateSet: JSON.stringify(candidates), expiresAt: currentReport?.expiresAt ?? 0,
      ...(cooling && { cooling,
        keyOrModel: cooling.modelCoolingKeyCount >= 2 && cooling.keyCoolingModelCount >= 2 ? 'unclear'
          : cooling.modelCoolingKeyCount >= 2 ? 'investigate_model_limits'
          : cooling.keyCoolingModelCount >= 2 ? 'investigate_key_limits' : 'insufficient_evidence' }),
      ...providerResult,
    };
    publish(key, report);
    if ((!baseline && !canReviewStructured && !canReviewDocument && !canReviewRecovery) || pending || now() < nextCallAt || (lastCall.get(key) ?? -Infinity) > now() - INTERVAL) return;
    const captured = report;
    lastCall.delete(key);
    lastCall.set(key, now());
    while (lastCall.size > MAX_REPORTS) lastCall.delete(lastCall.keys().next().value);
    // Bound even fast failed calls; no provider I/O is awaited by inference.
    nextCallAt = now() + 60_000;
    pending = Promise.resolve().then(async () => {
      const options = Object.fromEntries(rows.map(({ model }, i) => ['option_' + i, model]));
      const response = await decide({
        model: DECISION_MODEL,
        input: JSON.stringify({ cohort, rows, ...(cooling && { cooling }), ...(canReviewStructured && { structured }), ...(canReviewDocument && { document: documentReport }), ...(canReviewRecovery && { recovery: recoveryReport }) }),
        questions: {
          ...(baseline && { model: { type: 'choice', criteria: options,
            instructions: 'Which eligible model best balances complete replies and latency for this operation? Use the observed aggregate counts and latency. When rating a retry cohort prioritize recovery from that failure. Compare first-text latency on streams only when comparable samples exist.' } }),
          ...(cooling && { cooldown: { type: 'choice', criteria: coolingChoices,
            instructions: 'Classify the observed cooling pattern for review, never as authorization to change a retry or key. Use unclear when the signals overlap or evidence is weak.' } }),
          ...(canReviewStructured && { structured: { type: 'choice', criteria: structuredChoices,
            instructions: 'Use only these verified JSON output counts. Unverified outputs are not validation failures. Recommend review only if the difference is convincing. This is not schema validation or authorization to change routing.' } }),
          ...(canReviewDocument && { document: { type: 'choice', criteria: documentChoices,
            instructions: 'Assess the difference between comparable large PDF and plain-text timeout counts. Never infer anything about document contents, and do not recommend changing any unrelated routes.' } }),
          ...(canReviewRecovery && { recovery: { type: 'choice', criteria: recoveryChoices,
            instructions: 'Use only fresh results observed after the cooldown. A recommendation is for review and never restores any model or credential.' } }),
        },
      });
      const answer = response?.data?.answers?.model;
      const selected = baseline ? typedChoice(answer, options) : null;
      const structuredAdvice = canReviewStructured ? typedChoice(response?.data?.answers?.structured, structuredChoices) : null;
      const documentAdvice = canReviewDocument ? typedChoice(response?.data?.answers?.document, documentChoices) : null;
      const recoveryAdvice = canReviewRecovery ? typedChoice(response?.data?.answers?.recovery, recoveryChoices) : null;
      const cooldownAdvice = cooling ? typedChoice(response?.data?.answers?.cooldown, coolingChoices) : null;
      if (response?.status !== 200 || (!selected && !cooldownAdvice && !structuredAdvice && !documentAdvice && !recoveryAdvice)) return;
      const latest = reports.get(key);
      if (latest?.candidateSet !== captured.candidateSet) return; // Candidate configuration changed.
      publish(key, { ...latest, recommendation: selected ? options[selected] : null,
        confidence: selected ? answer.confidence : null, ...(cooldownAdvice && { cooldownAdvice }),
        ...(structuredAdvice && structuredKey === latest.structuredKey && { structuredAdvice }),
        ...(documentAdvice && documentKey === latest.documentKey && { documentAdvice }),
        ...(recoveryAdvice && recoveryKey === latest.recoveryKey && recoveryPairCurrent(recovery, now()) && { recoveryAdvice }), expiresAt: now() + INTERVAL });
    }).catch(() => {}).finally(() => { pending = null; });
  }

  return {
    observe: stats.observe,
    compare,
    async flush() { await pending; },
    reports() {
      return [...reports.values()].filter(row => row.observedAt >= now() - 15 * 60_000).map(
        ({ candidateSet, expiresAt, recommendation, confidence, cooldownAdvice, structuredKey, structuredAdvice, documentKey, documentAdvice, recoveryKey, recoveryAdvice, recoveryPair, modelRecovery, ...row }) => ({
          ...structuredClone(row),
          decisionModel: expiresAt > now() ? recommendation ?? null : null,
          confidence: expiresAt > now() ? confidence ?? null : null,
          decisionKeyOrModel: expiresAt > now() ? cooldownAdvice ?? null : null,
          ...(row.structuredOutput && { decisionStructuredOutput: expiresAt > now() ? structuredAdvice ?? null : null }),
          ...(row.largeDocument && { decisionLargeDocument: expiresAt > now() ? documentAdvice ?? null : null }),
          ...(modelRecovery && { modelRecovery: recoveryPairCurrent(recoveryPair, now()) ? structuredClone(modelRecovery) : { id: 8, status: 'insufficient_evidence' },
            decisionModelRecovery: expiresAt > now() && recoveryPairCurrent(recoveryPair, now()) ? recoveryAdvice ?? null : null }),
        }));
    },
  };
}

export const routingShadow = createRoutingShadow();
