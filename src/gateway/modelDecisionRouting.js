import { createRoutingShadowStats, SHADOW_MIN_SAMPLE } from './routingShadowStats.js';
import { requestGeminiDecision } from '../services/gemini.js';

export const DECISION_MODEL = 'gemini-decision-2';
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const ROUTE_ID = /^[a-z0-9_]{1,80}$/;
const MAX_CACHE = 128;
const REFRESH_MS = 5 * 60_000;
const RETRY_MS = 60_000;
const MAX_IN_FLIGHT = 2;
const MAX_CANDIDATES = 8;
const ATTEMPT_BURST = 2;
const ATTEMPT_REFILL_MS = 10_000;
// A bounded, content-free description of the provider request. No prompt,
// attachment, function schema/name, history text, or account data is included.
const REQUEST_FEATURES = ['instruction', 'tools', 'structured_json', 'images', 'files', 'thinking_budget'];

// These labels identify the provider-advertised family, not an invented
// benchmark quality score. Only bounded measured evidence accompanies them.
export function describeDecisionCandidate(id, bounds) {
  const tier = /(?:^|-)flash-lite(?:-|$)/i.test(id) ? 'flash-lite family' : /(?:^|-)flash(?:-|$)/i.test(id) ? 'flash family' : /(?:^|-)pro(?:-|$)/i.test(id) ? 'pro family' : 'unclassified family';
  return id + ' (' + tier + '; text operation compatible; actual quality not measured by family name)' +
    (bounds ? '; provider-advertised token limits: ' + JSON.stringify(bounds) : '; token limits not provided');
}
export const activeDecisionKey = () => process.env.GATEWAY_DECISION_ACTIVE_GEMINI_KEY?.trim() || null;
export function validDecisionRanking(answer, criteria) {
  const scores = answer?.probabilities, options = Object.keys(criteria);
  if (answer?.type !== 'choice' || !Object.hasOwn(criteria, answer.choice) ||
      !Number.isFinite(answer.confidence) || answer.confidence < 0.55 || answer.confidence > 1 ||
      !scores || typeof scores !== 'object' || Array.isArray(scores) || Object.keys(scores).length !== options.length ||
      options.some(option => !Object.hasOwn(scores, option) || !Number.isFinite(scores[option]) ||
        scores[option] < 0 || scores[option] > 1 || scores[option] > scores[answer.choice]) ||
      Math.abs(options.reduce((total, option) => total + scores[option], 0) - 1) > 0.02 || scores[answer.choice] < 0.55) return null;
  return options.sort((a,b)=>scores[b]-scores[a]);
}
export function createModelDecisionRanker({
  key = activeDecisionKey, decide = (...args) => requestGeminiDecision(...args), now = Date.now,
  observations = createRoutingShadowStats({now}),
} = {}) {
  const cache = new Map();
  const pending = new Map();
  let unavailableUntil = 0;
  let observedKey = null, keyEpoch = 0;
  function currentKey() {
    const value=key();
    const current=typeof value==='string'&&value?value:null;
    if (observedKey!==current) {
      observedKey=current; keyEpoch++; cache.clear(); unavailableUntil=0;
    }
    return current;
  }
  let availableAttempts = ATTEMPT_BURST, refillAt = now();
  function takeAttempt() {
    const time = now();
    const elapsed = Math.max(0, Math.floor((time - refillAt) / ATTEMPT_REFILL_MS));
    if (elapsed > 0) {
      availableAttempts = Math.min(ATTEMPT_BURST, availableAttempts + elapsed);
      refillAt += elapsed * ATTEMPT_REFILL_MS;
    }
    if (!availableAttempts) return false;
    availableAttempts--;
    return true;
  }
  const counters = { eligible: 0, cacheHits: 0, misses: 0, backgroundAttempts: 0, accepted: 0, abstained: 0,
    failed: 0, reordered: 0, appliedReorders: 0, throttled:0, coldBaseline:0 };
  function count(name) { counters[name] = Math.min(2_147_483_647, counters[name] + 1); }

  function evidence(route, candidates, shape) {
    return Object.fromEntries(observations.snapshot(route,candidates,'primary',shape ?? 0).map(row=>[
      row.model, row.samples < SHADOW_MIN_SAMPLE ? null : {
        sampleBand: row.samples >= 100 ? '100+' : '30-99',
        successRateBand: Math.floor(row.ok * 10 / row.samples) * 10,
        errorRateBand: Math.ceil((row.samples-row.ok)*10/row.samples)*10,
        p95LatencyUpperMs: row.successfulLatencyP95UpperMs,
      },
    ]));
  }
  async function recommend(route, candidates, capturedKey, observed, bounds) {
    const criteria = Object.fromEntries(candidates.map((id, i) => ['option_' + i,
      describeDecisionCandidate(id,bounds[id]) + '; recent comparable primary observations: ' + (observed[id] ? JSON.stringify(observed[id]) : 'insufficient samples')]));
    const {status,data} = await decide(capturedKey, {
      model: DECISION_MODEL, input: JSON.stringify(route),
      questions: { model: { type:'choice', criteria,
        instructions:'Rank only compatible models for this application operation and coarse request features. Prefer measured reliability and latency for comparable samples. Family labels and missing measurements do not prove quality, difficulty, availability or speed. If the evidence is insufficient or conflicting, abstain with low confidence. Context size is a capacity hint, not difficulty. Do not infer private content.' } },
    }, {timeoutMs:2500});
    if (status!==200) throw new Error('Decision provider unavailable');
    return validDecisionRanking(data?.answers?.model,criteria)?.map(option=>candidates[Number(option.slice(7))]) ?? null;
  }

  function rank({ product, operation, kind, shape, contextSize }, candidates, capabilityBounds) {
    if (!Array.isArray(candidates) || candidates.length < 2 || candidates.length > MAX_CANDIDATES || ![product, operation, kind].every(id => typeof id === 'string' && ROUTE_ID.test(id)) ||
        !['generate', 'stream'].includes(kind) || !candidates.every(id => typeof id === 'string' && MODEL_ID.test(id)) ||
        new Set(candidates).size !== candidates.length ||
        (shape !== undefined && (!Number.isInteger(shape) || shape < 0 || shape >= 2 ** REQUEST_FEATURES.length)) ||
        (contextSize !== undefined && !['short', 'medium', 'long'].includes(contextSize))) return candidates;
    const route = { product, operation, kind, ...(shape !== undefined && { features: REQUEST_FEATURES.filter((_, index) => shape & (1 << index)) }),
      ...(contextSize !== undefined && { contextSize }) };
    const capturedKey=currentKey(), capturedEpoch=keyEpoch;
    if (!capturedKey) return candidates;
    const snapshot = [...candidates];
    const observed = evidence(route,snapshot,shape);
    const validLimit=value=>Number.isSafeInteger(value)&&value>0&&value<=2_147_483_647;
    const bounds=Object.fromEntries(snapshot.flatMap(id=>{
      const row=capabilityBounds?.[id];
      return row&&(validLimit(row.input)||validLimit(row.output))?[[id,{...(validLimit(row.input)&&{input:row.input}),...(validLimit(row.output)&&{output:row.output})}]]:[];
    }));
    const cacheKey = JSON.stringify([capturedEpoch, route, snapshot, observed, bounds]);
    count('eligible');
    const entry = cache.get(cacheKey);
    if (entry?.expires > now()) {
      count('cacheHits');
      if (entry.models?.some((model, index) => model !== candidates[index])) count('reordered');
      return entry.models?.slice() ?? candidates;
    }
    count('misses');
    count('coldBaseline');
    // A cold/missing provider must never delay a foreground inference.
    if (pending.has(cacheKey) || pending.size >= MAX_IN_FLIGHT || now() < unavailableUntil) return candidates;
    if (!takeAttempt()) { count('throttled'); return candidates; }
    count('backgroundAttempts');
    let failed = false;
    const task = recommend(route, snapshot, capturedKey, observed, bounds)
      .catch(() => { failed = true; count('failed'); if (keyEpoch===capturedEpoch) unavailableUntil = now() + RETRY_MS; return null; })
      .then(models => {
        if (!failed) count(models ? 'accepted' : 'abstained');
        if (keyEpoch!==capturedEpoch) return;
        cache.delete(cacheKey);
        cache.set(cacheKey, { models, expires: now() + (models ? REFRESH_MS : RETRY_MS) });
        while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
      })
      .finally(() => pending.delete(cacheKey));
    pending.set(cacheKey, task);
    return candidates;
  }

  return { rank, available:()=>Boolean(currentKey()), observe(route, evidence) { observations.observe(route,evidence); }, recordAppliedReorder() { count('appliedReorders'); },
    snapshot() { return { ...counters, cacheEntries: cache.size, inFlight: pending.size,
      backoffMs: Math.max(0, Math.min(RETRY_MS, Math.ceil(unavailableUntil - now()))) }; },
    async flush() { await Promise.all(pending.values()); } };
}

export const modelDecisionRanker = createModelDecisionRanker();
