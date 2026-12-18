// Capability aware text model choice, plus a short in-process memo of models
// that answered HTTP 400 for an unsupported feature.

const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

export function providerModelFamily(model) {
  if (typeof model !== 'string' || !MODEL_ID.test(model)) return null;
  if (/^gemini-decision(?:-|$)/i.test(model)) return 'decision';
  if (/(?:^|[-_.])(?:live|native-audio|translate)(?:[-_.]|$)/i.test(model)) return 'live';
  if (/(?:^|[-_.])tts(?:[-_.]|$)/i.test(model)) return 'speak';
  if (/(?:^|[-_.])(?:image|imagen|banana)(?:[-_.]|$)/i.test(model)) return 'image';
  if (/(?:^|[-_.])(?:embed|embedding)(?:[-_.]|$)/i.test(model)) return 'embed';
  if (/(?:^|[-_.])audio(?:[-_.]|$)/i.test(model)) return 'audio';
  return 'text';
}

export function legacyGenerationFamily(modalities) {
  if (Array.isArray(modalities) && modalities.includes('IMAGE')) return 'image';
  if (Array.isArray(modalities) && modalities.includes('AUDIO')) return 'speak';
  return 'text';
}

export function legacyModelCandidates(models, family, { systemInstruction, tools } = {}) {
  const ordered = Array.isArray(models) ? [...new Set(models)].filter(model => providerModelFamily(model) === family) : [];
  return family === 'text' && (systemInstruction || tools?.length) ? ordered.filter(modelAcceptsInstructionsAndTools) : ordered;
}

export function hasNativeSignedHistory(history) {
  return Array.isArray(history) && history.some(turn =>
    turn?.role === 'model' && Array.isArray(turn.parts) && turn.parts.some(part =>
      typeof part?.thoughtSignature === 'string' && part.thoughtSignature.length > 0 &&
      part.thoughtSignature !== 'skip_thought_signature_validator'));
}

// Models that reject systemInstruction and tools with HTTP 400.
const NO_INSTRUCTION_OR_TOOLS = /^gemma-/i;

export const REJECTED_MODEL_TTL_MS = 10 * 60 * 1000;
export const REJECTED_MODEL_MAX = 64;

const rejected = new Map(); // feature scope + model -> expiry (ms since epoch)
const rejectionKey = (model, scope) => `${scope}:${model}`;

export function modelAcceptsInstructionsAndTools(model) {
  return !NO_INSTRUCTION_OR_TOOLS.test(model);
}

export function rememberRejectedModel(model, now = Date.now(), scope = '*') {
  if (typeof model !== 'string' || !model) return;
  const key = rejectionKey(model, scope);
  rejected.delete(key);
  rejected.set(key, now + REJECTED_MODEL_TTL_MS);
  // Maps keep insertion order, so the first key is the oldest entry.
  while (rejected.size > REJECTED_MODEL_MAX) rejected.delete(rejected.keys().next().value);
}

export function isRecentlyRejectedModel(model, now = Date.now(), scope = '*') {
  for (const key of new Set([rejectionKey(model, scope), rejectionKey(model, '*')])) {
    const expiresAt = rejected.get(key);
    if (expiresAt > now) return true;
    if (expiresAt !== undefined) rejected.delete(key);
  }
  return false;
}

export function clearRejectedModels() {
  rejected.clear();
}

/**
 * Removes models that cannot serve this request. A request with a system
 * instruction or tools skips the models that reject them. Recently rejected
 * models are skipped too, unless that would leave nothing to try.
 */
export function selectTextModels(models, { needsInstructionOrTools, rejectionScope = '*' }) {
  const capable = needsInstructionOrTools ? models.filter(modelAcceptsInstructionsAndTools) : models;
  const now = Date.now();
  const healthy = capable.filter(model => !isRecentlyRejectedModel(model, now, rejectionScope));
  return healthy.length > 0 ? healthy : capable;
}
