// In-process health of (key, model) pairs and of models, used to keep traffic on
// the working model and key until they actually fail.
//
// - A 429 cools only the (key, model) pair that was limited. The same key stays
//   usable for other models.
// - When several keys are limited on one model, the model is demoted for a short
//   time, so new requests start on a model that works instead of failing first.
// - Models are only reordered, never removed: a demoted model is still tried last.
// - After the cooldown the preferred model is first again with no extra step.
//
// State is a cache. A restart only means one more failed attempt per pair.

export const MINUTE_COOLDOWN_MS = 60_000;
export const DAILY_COOLDOWN_MS = 10 * 60_000;
export const MODEL_DEMOTE_MS = 30_000;
export const MODEL_DEMOTE_AFTER_KEYS = 2;
const MAX_ENTRIES = 2_000;

const pairs = new Map(); // `${model}|${keyId}` -> expiry ms
const demoted = new Map(); // model -> expiry ms

function prune(map, now) {
  if (map.size <= MAX_ENTRIES) return;
  for (const [key, expiry] of map) if (expiry <= now) map.delete(key);
  // Maps keep insertion order, so the first key is the oldest entry.
  while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
}

function live(map, key, now) {
  const expiry = map.get(key);
  if (expiry === undefined) return false;
  if (expiry <= now) {
    map.delete(key);
    return false;
  }
  return true;
}

/** Records a provider 429 for this key and model. Returns how many keys are cooling for the model. */
export function markRateLimited(keyId, model, { scope = 'minute', now = Date.now() } = {}) {
  if (typeof keyId !== 'string' || typeof model !== 'string') return 0;
  const ttl = scope === 'day' ? DAILY_COOLDOWN_MS : MINUTE_COOLDOWN_MS;
  const id = `${model}|${keyId}`;
  pairs.delete(id);
  pairs.set(id, now + ttl);
  prune(pairs, now);
  const cooling = coolingKeyIds(model, now).length;
  if (cooling >= MODEL_DEMOTE_AFTER_KEYS) {
    demoted.delete(model);
    demoted.set(model, now + MODEL_DEMOTE_MS);
    prune(demoted, now);
  }
  return cooling;
}

/** Records a 5xx or timeout for a model. Short demotion only, never a key cooldown. */
export function markModelFailed(model, now = Date.now()) {
  if (typeof model !== 'string') return;
  demoted.delete(model);
  demoted.set(model, now + MODEL_DEMOTE_MS);
  prune(demoted, now);
}

export function isKeyCooling(keyId, model, now = Date.now()) {
  return live(pairs, `${model}|${keyId}`, now);
}

/** Key ids currently cooling for this model. Pass them as excludeIds when picking a key. */
export function coolingKeyIds(model, now = Date.now()) {
  const prefix = `${model}|`;
  const ids = [];
  for (const [id, expiry] of pairs) {
    if (!id.startsWith(prefix)) continue;
    if (expiry <= now) pairs.delete(id);
    else ids.push(id.slice(prefix.length));
  }
  return ids;
}

/** Number of models this key is cooling on. 2 or more means the key itself is exhausted. */
export function coolingModelCount(keyId, now = Date.now()) {
  const suffix = `|${keyId}`;
  let count = 0;
  for (const [id, expiry] of pairs) if (id.endsWith(suffix) && expiry > now) count++;
  return count;
}

export function isModelDemoted(model, now = Date.now()) {
  return live(demoted, model, now);
}

/**
 * Keeps the configured order, except demoted models move behind the healthy ones.
 * Nothing is dropped, so a request can still use a demoted model as a last resort.
 */
export function orderModels(models, now = Date.now()) {
  const healthy = [];
  const weak = [];
  for (const model of models) (isModelDemoted(model, now) ? weak : healthy).push(model);
  return weak.length && healthy.length ? [...healthy, ...weak] : models;
}

export function resetProviderHealth() {
  pairs.clear();
  demoted.clear();
}
