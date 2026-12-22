import { config } from '../config.js';
import { acquireGatewayCredential, getActiveCredentialMaterial, releaseGatewayCredential } from '../db/credentials.js';
import { credentialProductForPool } from './sharedPoolProducts.js';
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

export function createModelDecisionRanker({
  acquire = acquireGatewayCredential, material = getActiveCredentialMaterial,
  release = releaseGatewayCredential, decide = (...args) => requestGeminiDecision(...args),
  poolMode = () => config.gatewaySharedPoolMode, now = Date.now,
} = {}) {
  const cache = new Map();
  const pending = new Map();
  let unavailableUntil = 0;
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

  async function recommend(route, candidates, foregroundCredentialId, capturedPoolMode) {
    const lease = await acquire({ product: credentialProductForPool(route.product, capturedPoolMode), ttlMs: 20_000,
      ...(foregroundCredentialId && { excludeIds: [foregroundCredentialId] }) });
    if (!lease) return null;
    try {
      const key = await material(lease.credentialId, { lease });
      if (!key) return null;
      const criteria = Object.fromEntries(candidates.map((id, i) => ['option_' + i, id]));
      const { status, data } = await decide(key, {
        model: DECISION_MODEL,
        input: JSON.stringify(route),
        questions: { model: { type: 'choice', criteria,
          instructions: 'Rank compatible models for this application operation and coarse request features. Prefer reliable, stable models and complete, correct replies with the requested features. Context size is only a context-capacity/load hint, not evidence of question difficulty. Prioritize low latency for cleanup, commands, and short chat. For complex generation and solving, prioritize reasoning and output quality. If unsure, do not favor any model strongly.' } },
      }, { timeoutMs: 2500 });
      const answer = data?.answers?.model;
      const scores = answer?.probabilities;
      const options = Object.keys(criteria);
      if (status !== 200) throw new Error('Decision provider unavailable');
      if (answer?.type !== 'choice' || !Object.hasOwn(criteria, answer.choice) ||
          !Number.isFinite(answer.confidence) || answer.confidence < 0.55 || answer.confidence > 1 ||
          !scores || typeof scores !== 'object' || Array.isArray(scores) || Object.keys(scores).length !== options.length ||
          options.some(option => !Object.hasOwn(scores, option) || !Number.isFinite(scores[option]) ||
            scores[option] < 0 || scores[option] > 1 || scores[option] > scores[answer.choice]) ||
          Math.abs(options.reduce((total, option) => total + scores[option], 0) - 1) > 0.02 ||
          scores[answer.choice] < 0.55) return null;
      return options.sort((a, b) => scores[b] - scores[a]).map(option => criteria[option]);
    } finally { await release(lease); }
  }

  function rank({ product, operation, kind, shape, contextSize }, candidates, foregroundCredentialId) {
    if (!Array.isArray(candidates) || candidates.length < 2 || candidates.length > MAX_CANDIDATES || ![product, operation, kind].every(id => typeof id === 'string' && ROUTE_ID.test(id)) ||
        !['generate', 'stream'].includes(kind) || !candidates.every(id => typeof id === 'string' && MODEL_ID.test(id)) ||
        new Set(candidates).size !== candidates.length ||
        (shape !== undefined && (!Number.isInteger(shape) || shape < 0 || shape >= 2 ** REQUEST_FEATURES.length)) ||
        (contextSize !== undefined && !['short', 'medium', 'long'].includes(contextSize))) return candidates;
    const route = { product, operation, kind, ...(shape !== undefined && { features: REQUEST_FEATURES.filter((_, index) => shape & (1 << index)) }),
      ...(contextSize !== undefined && { contextSize }) };
    const capturedPoolMode = poolMode();
    const snapshot = [...candidates];
    const key = JSON.stringify([route, snapshot, capturedPoolMode]);
    count('eligible');
    const entry = cache.get(key);
    if (entry?.expires > now()) {
      count('cacheHits');
      if (entry.models?.some((model, index) => model !== candidates[index])) count('reordered');
      return entry.models?.slice() ?? candidates;
    }
    count('misses');
    count('coldBaseline');
    // A cold/missing provider must never delay a foreground inference.
    if (pending.has(key) || pending.size >= MAX_IN_FLIGHT || now() < unavailableUntil) return candidates;
    if (!takeAttempt()) { count('throttled'); return candidates; }
    count('backgroundAttempts');
    let failed = false;
    const task = recommend(route, snapshot, foregroundCredentialId, capturedPoolMode)
      .catch(() => { failed = true; count('failed'); unavailableUntil = now() + RETRY_MS; return null; })
      .then(models => {
        if (!failed) count(models ? 'accepted' : 'abstained');
        cache.delete(key);
        cache.set(key, { models, expires: now() + (models ? REFRESH_MS : RETRY_MS) });
        while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
      })
      .finally(() => pending.delete(key));
    pending.set(key, task);
    return candidates;
  }

  return { rank, recordAppliedReorder() { count('appliedReorders'); },
    snapshot() { return { ...counters, cacheEntries: cache.size, inFlight: pending.size,
      backoffMs: Math.max(0, Math.min(RETRY_MS, Math.ceil(unavailableUntil - now()))) }; },
    async flush() { await Promise.all(pending.values()); } };
}

export const modelDecisionRanker = createModelDecisionRanker();
