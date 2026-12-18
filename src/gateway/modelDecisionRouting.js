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

export function createModelDecisionRanker({
  acquire = acquireGatewayCredential, material = getActiveCredentialMaterial,
  release = releaseGatewayCredential, decide = (...args) => requestGeminiDecision(...args),
  poolMode = () => config.gatewaySharedPoolMode, now = Date.now,
} = {}) {
  const cache = new Map();
  const pending = new Map();
  let unavailableUntil = 0;

  async function recommend(route, candidates, foregroundCredentialId) {
    const lease = await acquire({ product: credentialProductForPool(route.product, poolMode()), ttlMs: 20_000,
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
          instructions: 'Rank compatible models for this application operation. Prefer reliable, stable models. Prioritize low latency for cleanup, commands, and short chat. For complex generation and solving, prioritize reasoning and output quality. If unsure, do not favor any model strongly.' } },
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
          Math.abs(options.reduce((total, option) => total + scores[option], 0) - 1) > 0.02) return null;
      return options.sort((a, b) => scores[b] - scores[a]).map(option => criteria[option]);
    } finally { await release(lease); }
  }

  function rank({ product, operation, kind }, candidates, foregroundCredentialId) {
    if (candidates.length < 2 || candidates.length > 5 || ![product, operation, kind].every(id => typeof id === 'string' && ROUTE_ID.test(id)) ||
        !['generate', 'stream'].includes(kind) || !candidates.every(id => MODEL_ID.test(id))) return candidates;
    const route = { product, operation, kind };
    const key = JSON.stringify([route, candidates, poolMode()]);
    const entry = cache.get(key);
    if (entry?.expires > now()) return entry.models?.slice() ?? candidates;
    // A cold/missing provider must never delay a foreground inference.
    if (pending.has(key) || pending.size >= MAX_IN_FLIGHT || now() < unavailableUntil) return candidates;
    const task = recommend(route, candidates, foregroundCredentialId)
      .catch(() => { unavailableUntil = now() + RETRY_MS; return null; })
      .then(models => {
        cache.delete(key);
        cache.set(key, { models, expires: now() + (models ? REFRESH_MS : RETRY_MS) });
        while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
      })
      .finally(() => pending.delete(key));
    pending.set(key, task);
    return candidates;
  }

  return { rank, async flush() { await Promise.all(pending.values()); } };
}

export const modelDecisionRanker = createModelDecisionRanker();
