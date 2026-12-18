import { isModelDemoted, observedRecoveryEpoch } from './providerHealth.js';
import { SHADOW_MIN_SAMPLE } from './routingShadowStats.js';
import { evaluateOpsShadow } from './opsShadowPlaybook.js';

const eligibleRecovery = (model, now, scope) => !isModelDemoted(model, now, scope);

export function captureRecoveryPair(models, { scope, documentClass = null, clock = Date.now() } = {}) {
  const candidate = models.find(model => eligibleRecovery(model, clock, scope) && observedRecoveryEpoch(model, clock) !== null);
  if (!candidate) return null;
  const incumbent = models.find(model => model !== candidate && eligibleRecovery(model, clock, scope) &&
    observedRecoveryEpoch(model, clock) === null);
  if (!incumbent) return null;
  const epoch = observedRecoveryEpoch(candidate, clock);
  return { candidate, incumbent, epoch, scope, session: JSON.stringify([candidate, incumbent, epoch, documentClass]) };
}

export function recoveryPairCurrent(pair, now = Date.now()) {
  return pair && observedRecoveryEpoch(pair.candidate, now) === pair.epoch && eligibleRecovery(pair.candidate, now, pair.scope) &&
    observedRecoveryEpoch(pair.incumbent, now) === null && eligibleRecovery(pair.incumbent, now, pair.scope);
}

export function compareRecoveredModels({ pair, rows, now = Date.now }) {
  if (!recoveryPairCurrent(pair, now())) return { id: 8, status: 'insufficient_evidence' };
  const candidate = rows.find(row => row.model === pair.candidate);
  const incumbent = rows.find(row => row.model === pair.incumbent);
  if (![candidate, incumbent].every(row => row && row.samples >= SHADOW_MIN_SAMPLE && row.successfulLatencyP95UpperMs > 0)) {
    return { id: 8, status: 'insufficient_evidence' };
  }
  const { status, baseline, options } = evaluateOpsShadow({ id: 8, observedAt: now(),
    samples: Math.min(candidate.samples, incumbent.samples),
    stats: { cooldownElapsed: true, probeSuccessRate: candidate.ok / candidate.samples, baselineSuccessRate: incumbent.ok / incumbent.samples,
      probeP95Ms: candidate.successfulLatencyP95UpperMs, baselineP95Ms: incumbent.successfulLatencyP95UpperMs },
  }, { now });
  const obs = row => ({ model: row.model, samples: row.samples, completed: row.ok, p95UpperMs: row.successfulLatencyP95UpperMs });
  return { id: 8, status, baseline, options, candidate: obs(candidate), incumbent: obs(incumbent) };
}
