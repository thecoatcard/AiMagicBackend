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
const demotionHistory = new Map(); // exact latest cooldown receipt, retained for shadow only
const SHADOW_RECOVERY_MS = 15 * 60_000;
const emptyOnce = new Map(); // route + request shape + model -> recent verified empty reply
const weakReplies = new Map(); // same scope, after repeated empty replies
const firstOutputSlows = new Map(); // scoped observed provider silence, not queue or client cancellation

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
  const until = Math.max(pairs.get(id) ?? 0, now + ttl);
  pairs.delete(id);
  pairs.set(id, until);
  prune(pairs, now);
  const cooling = coolingKeyIds(model, now).length;
  if (cooling >= MODEL_DEMOTE_AFTER_KEYS) {
    markModelFailed(model, now);
  }
  return cooling;
}

/** Records a 5xx or timeout for a model. Short demotion only, never a key cooldown. */
export function markModelFailed(model, now = Date.now()) {
  if (typeof model !== 'string') return;
  demoted.delete(model);
  const expiresAt = now + MODEL_DEMOTE_MS;
  demoted.set(model, expiresAt);
  prune(demoted, now);
  demotionHistory.delete(model);
  demotionHistory.set(model, expiresAt);
  prune(demotionHistory, now - SHADOW_RECOVERY_MS);
}

export function observedRecoveryEpoch(model, now = Date.now()) {
  const expiry = demotionHistory.get(model);
  if (expiry === undefined || expiry > now) return null;
  if (expiry + SHADOW_RECOVERY_MS <= now) { demotionHistory.delete(model); return null; }
  return expiry;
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

const weakKey = (model, scope) => JSON.stringify([model, scope]);

export function markStreamFailure(model, scope, now = Date.now()) {
  weakReplies.set(weakKey(model, scope), now + 5 * MINUTE_COOLDOWN_MS);
  prune(weakReplies, now);
}

/** A confirmed server first-output deadline after substantial upstream wait.
 * Reorder, never remove, the model for this request shape. A second stall
 * extends the short cooldown; no global or credential quarantine. */
export function markSlowFirstOutput(model, scope, now = Date.now()) {
  const key = weakKey(model, scope);
  const repeat = live(firstOutputSlows, key, now);
  firstOutputSlows.set(key, now + 2 * MINUTE_COOLDOWN_MS);
  weakReplies.set(key, Math.max(weakReplies.get(key) ?? 0, now + (repeat ? 2 * MINUTE_COOLDOWN_MS : MODEL_DEMOTE_MS)));
  prune(firstOutputSlows, now);
  prune(weakReplies, now);
}
export function markEmptyModelReply(model, scope, now = Date.now()) {
  const key = weakKey(model, scope);
  if (live(emptyOnce, key, now)) {
    weakReplies.set(key, now + MODEL_DEMOTE_MS);
    prune(weakReplies, now);
  }
  emptyOnce.set(key, now + MODEL_DEMOTE_MS);
  prune(emptyOnce, now);
}

export function isModelDemoted(model, now = Date.now(), weakScope) {
  return live(demoted, model, now) || (weakScope !== undefined && live(weakReplies, weakKey(model, weakScope), now));
}

/**
 * Keeps the configured order, except demoted models move behind the healthy ones.
 * Nothing is dropped, so a request can still use a demoted model as a last resort.
 */
export function orderModels(models, now = Date.now(), weakScope) {
  const healthy = [];
  const weak = [];
  for (const model of models) (isModelDemoted(model, now, weakScope) ? weak : healthy).push(model);
  return weak.length && healthy.length ? [...healthy, ...weak] : models;
}

export function resetProviderHealth() {
  pairs.clear();
  demoted.clear();
  demotionHistory.clear();
  emptyOnce.clear();
  weakReplies.clear();
  firstOutputSlows.clear();
}
