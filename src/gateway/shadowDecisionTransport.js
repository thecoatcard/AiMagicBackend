import { requestGeminiDecision } from '../services/gemini.js';

// Do not lease anything from the serving pools for observational work. The
// optional key should belong to an isolated Gemini project/quota budget.
export async function requestShadowDecision(payload) {
  const key = process.env.GATEWAY_DECISION_SHADOW_GEMINI_KEY?.trim();
  if (!key) return null;
  return requestGeminiDecision(key, payload, { timeoutMs: 2500 });
}
