// Capability aware text model choice, plus a short in-process memo of models
// that answered HTTP 400 for an unsupported feature.

// Models that reject systemInstruction and tools with HTTP 400.
const NO_INSTRUCTION_OR_TOOLS = /^gemma-/i;

export const REJECTED_MODEL_TTL_MS = 10 * 60 * 1000;
export const REJECTED_MODEL_MAX = 64;

const rejected = new Map(); // model -> expiry (ms since epoch)

export function modelAcceptsInstructionsAndTools(model) {
  return !NO_INSTRUCTION_OR_TOOLS.test(model);
}

export function rememberRejectedModel(model, now = Date.now()) {
  if (typeof model !== 'string' || !model) return;
  rejected.delete(model);
  rejected.set(model, now + REJECTED_MODEL_TTL_MS);
  // Maps keep insertion order, so the first key is the oldest entry.
  while (rejected.size > REJECTED_MODEL_MAX) rejected.delete(rejected.keys().next().value);
}

export function isRecentlyRejectedModel(model, now = Date.now()) {
  const expiresAt = rejected.get(model);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    rejected.delete(model);
    return false;
  }
  return true;
}

export function clearRejectedModels() {
  rejected.clear();
}

/**
 * Removes models that cannot serve this request. A request with a system
 * instruction or tools skips the models that reject them. Recently rejected
 * models are skipped too, unless that would leave nothing to try.
 */
export function selectTextModels(models, { needsInstructionOrTools }) {
  const capable = needsInstructionOrTools ? models.filter(modelAcceptsInstructionsAndTools) : models;
  const healthy = capable.filter(model => !isRecentlyRejectedModel(model));
  return healthy.length > 0 ? healthy : capable;
}
