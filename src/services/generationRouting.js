import { getBestModel } from '../redis/modelHealth.js';

export function hasNativeSignedHistory(history) {
  return Array.isArray(history) && history.some(turn =>
    turn?.role === 'model' && Array.isArray(turn.parts) && turn.parts.some(part =>
      typeof part?.thoughtSignature === 'string' && part.thoughtSignature.length > 0 &&
      part.thoughtSignature !== 'skip_thought_signature_validator' &&
      (typeof part.text === 'string' || typeof part.functionCall?.name === 'string')));
}

// Ranking can start anywhere in the configured list. Only dispatched models
// are excluded on a switch. Key rotation can still retry the current model.
export function createModelFallback(models) {
  const remaining = new Set(models);
  return {
    markAttempted(model) { remaining.delete(model); },
    async next(configuredOrder = false) {
      if (!remaining.size) return null;
      const candidates = [...remaining];
      if (configuredOrder) return candidates[0];
      const selected = await getBestModel(candidates);
      return remaining.has(selected) ? selected : null;
    },
  };
}
