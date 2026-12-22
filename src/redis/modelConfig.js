import { getRedis } from './client.js';
import { compareAndSetFallbackModels, getPersistentConfig } from '../db/config.js';
import { runScript } from './scripts.js';

const CONFIG_KEY = 'model:config';
const MAX_WRITE_ATTEMPTS = 8;
const CANONICAL_READ = { readConcern: { level: 'majority' }, readPreference: 'primary', timeoutMS: 5000 };
const PUBLISH_FALLBACK_MODELS = `
local current = tonumber(redis.call('HGET', KEYS[1], 'fallback_revision'))
local incoming = tonumber(ARGV[1])
if current and incoming <= current then return 0 end
redis.call('HSET', KEYS[1], 'fallback_revision', ARGV[1], 'fallback_models', ARGV[2], 'disabled_models', ARGV[3])
return 1
`;
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function parseModelList(raw, defaults = []) {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every(model => typeof model === 'string' && MODEL_ID.test(model))) {
      return [...new Set(parsed)];
    }
  } catch { /* Bad config is not a valid empty pool. */ }
  return [...defaults];
}

// Default fallback chain — most capable to lightest.
// Used when no admin override is stored in Redis.
// Gemma models reject systemInstruction and tools (HTTP 400), so they come last.
export const DEFAULT_FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-2.5-flash',
  'gemini-3-flash-live',
  'gemini-3-flash-live-preview',
  'gemini-3.5-live-translate-preview',
  'gemini-2.5-flash-preview-native-audio-dialog',
  'gemini-3.1-flash-tts-preview',
  'gemma-4-31b-it',
  'gemma-4-26b-a4b-it',
];

export const ALL_SUPPORTED_MODELS = [...DEFAULT_FALLBACK_MODELS, 'gemini-2.5-flash-image'];

// Default image generation models — models that support responseModalities: ["IMAGE", "TEXT"]
export const DEFAULT_IMAGE_MODELS = [
  'gemini-2.5-flash-image'
];

/**
 * Get the current fallback model list from Redis.
 * Falls back to DEFAULT_FALLBACK_MODELS if not configured.
 */
export async function getFallbackModels() {
  const redis = getRedis();
  const raw = await redis.hget(CONFIG_KEY, 'fallback_models');
  return parseModelList(raw, DEFAULT_FALLBACK_MODELS);
}

/**
 * Get the list of disabled fallback models from Redis.
 */
export async function getDisabledModels() {
  const redis = getRedis();
  const raw = await redis.hget(CONFIG_KEY, 'disabled_models');
  return parseModelList(raw);
}

async function readModelConfigSnapshot() {
  const [fallback, disabled] = await getRedis().hmget(CONFIG_KEY, 'fallback_models', 'disabled_models');
  return [parseModelList(fallback, DEFAULT_FALLBACK_MODELS), parseModelList(disabled)];
}

// The shared Redis hash is read once per lookup, not copied into a
// process-local TTL cache that cannot observe writes made on peer replicas.
let modelCacheEpoch = 0;

/** Get a single consistent snapshot of the configured and disabled fallback models. */
export async function getActiveFallbackModels() {
  for (let reads = 0; reads < 3; reads++) {
    const epoch = modelCacheEpoch;
    const [all, disabled] = await readModelConfigSnapshot();
    if (epoch === modelCacheEpoch) return all.filter(model => !disabled.includes(model));
  }
  throw new Error('Model configuration changed during the routing lookup');
}

/** One coherent active+disabled snapshot for Decision import eligibility. */
export async function getDecisionModelConfig() {
  for (let reads = 0; reads < 3; reads++) {
    const epoch = modelCacheEpoch;
    const [rawFallback, rawDisabled] = await getRedis().hmget(CONFIG_KEY, 'fallback_models', 'disabled_models');
    const disabled = rawDisabled == null ? [] : JSON.parse(rawDisabled);
    if (!Array.isArray(disabled) || !disabled.every(model => typeof model === 'string' && MODEL_ID.test(model))) {
      throw new Error('Disabled model configuration is unconfirmed');
    }
    if (epoch === modelCacheEpoch) {
      const disabledModels = [...new Set(disabled)];
      return { active: parseModelList(rawFallback, DEFAULT_FALLBACK_MODELS).filter(model => !disabledModels.includes(model)),
        disabled: disabledModels };
    }
  }
  throw new Error('Model configuration changed during the routing lookup');
}

/** Fence outstanding local reads after any admin model change. */
export function invalidateFallbackModelCache() {
  modelCacheEpoch++;
}

/**
 * Get image generation models from Redis.
 * Falls back to DEFAULT_IMAGE_MODELS if not configured.
 */
export async function getImageModels() {
  const redis = getRedis();
  const raw = await redis.hget(CONFIG_KEY, 'image_models');
  return parseModelList(raw, DEFAULT_IMAGE_MODELS);
}

/**
 * Get the full model config: primary_model (first in list) and fallback_models.
 */
export async function getModelConfig() {
  const [fallback_models, disabled_models] = await readModelConfigSnapshot();
  return {
    primary_model: fallback_models.find(m => !disabled_models.includes(m)) ?? null,
    fallback_models,
    disabled_models,
  };
}

async function publishFallbackModels(redis, snapshot) {
  const revision = snapshot.revision ?? 0;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid saved model revision');
  const result = await runScript(redis, PUBLISH_FALLBACK_MODELS, 1, CONFIG_KEY, String(revision),
    JSON.stringify(snapshot.fallback_models), JSON.stringify(snapshot.disabled_models ?? []));
  if (result !== 0 && result !== 1) throw new Error('Fallback configuration publication not acknowledged');
  if (result === 1) invalidateFallbackModelCache();
}

function modelWriteError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code, statusCode: code === 'MODEL_CONFIG_CONFLICT' ? 409 : 503 });
}

async function mutateFallbackModels(edit) {
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    let saved, configured, change, committed;
    try {
      saved = await getPersistentConfig('models', CANONICAL_READ);
      // Preserve a legacy Redis-only selection on the first canonical write if
      // no durable model document has ever been written.
      configured = saved
        ? [parseModelList(JSON.stringify(saved.fallback_models), DEFAULT_FALLBACK_MODELS),
          parseModelList(JSON.stringify(saved.disabled_models))]
        : await readModelConfigSnapshot();
      change = edit(...configured);
      if (change.snapshot) committed = await compareAndSetFallbackModels(saved?.revision, change.snapshot);
    } catch (cause) {
      throw modelWriteError('MODEL_CONFIG_SAVE_UNCONFIRMED', 'Could not confirm the model change. Refresh before retrying.', cause);
    }
    if (change.snapshot && !committed) continue;
    const projection = committed ?? (saved && Array.isArray(saved.fallback_models) ? saved : null);
    if (projection) {
      try { await publishFallbackModels(getRedis(), projection); }
      catch (cause) {
        throw modelWriteError('MODEL_CONFIG_PUBLISH_PENDING',
          'Saved model configuration is not yet confirmed live. Refresh before retrying.', cause);
      }
    }
    return change.result;
  }
  throw modelWriteError('MODEL_CONFIG_CONFLICT', 'Model configuration was edited concurrently. Refresh and try again.');
}

export async function updateModelConfig({ primaryModel, fallbackModels, disabledModels } = {}) {
  return mutateFallbackModels((current, currentlyDisabled) => {
    let models = fallbackModels ? [...new Set(fallbackModels)] : current;
    let disabled = disabledModels ? [...new Set(disabledModels)] : currentlyDisabled;
    if (primaryModel !== undefined) {
      models = [primaryModel, ...models.filter(model => model !== primaryModel)];
      disabled = disabled.filter(model => model !== primaryModel);
    }
    return { snapshot: { fallback_models: models, disabled_models: disabled }, result: undefined };
  });
}

/**
 * Load model configuration from MongoDB into Redis.
 * @param {import('ioredis').Redis} [client]
 */
export async function loadModelConfigFromDb(client) {
  const redis = client || getRedis();
  const [doc, image] = await Promise.all([
    getPersistentConfig('models', CANONICAL_READ),
    getPersistentConfig('image_models'),
  ]);
  const hasFallback = Array.isArray(doc?.fallback_models);
  const hasImage = Array.isArray(image?.image_models) && image.image_models.every(model =>
    typeof model === 'string' && MODEL_ID.test(model));
  await Promise.all([
    hasFallback && publishFallbackModels(redis, doc),
    hasImage && redis.hset(CONFIG_KEY, 'image_models', JSON.stringify([...new Set(image.image_models)])),
  ]);
  return hasFallback || hasImage;
}

/**
 * Add a model to the fallback chain.
 * @param {string} model
 * @param {'start'|'end'} position  Default: 'end'
 */
export async function addFallbackModel(model, position = 'end') {
  return mutateFallbackModels((models, disabled) => {
    if (models.includes(model)) return { result: { added: false, reason: 'already_exists' } };
    const next = position === 'start' ? [model, ...models] : [...models, model];
    return { snapshot: { fallback_models: next, disabled_models: disabled }, result: { added: true } };
  });
}

/**
 * Remove a model from the fallback chain.
 */
export async function removeFallbackModel(model) {
  return mutateFallbackModels((models, disabled) => {
    if (!models.includes(model)) return { result: { removed: false, reason: 'not_found' } };
    return {
      snapshot: { fallback_models: models.filter(item => item !== model), disabled_models: disabled.filter(item => item !== model) },
      result: { removed: true },
    };
  });
}

/**
 * Toggle the disabled state of a fallback model.
 * @param {string} model 
 * @param {boolean} disabled 
 */
export async function toggleFallbackModelStatus(model, disabled) {
  return mutateFallbackModels((models, currentDisabled) => {
    if (!models.includes(model)) return { result: { updated: false, reason: 'not_found' } };
    const next = disabled ? [...new Set([...currentDisabled, model])] : currentDisabled.filter(item => item !== model);
    return { snapshot: { fallback_models: models, disabled_models: next }, result: { updated: true } };
  });
}
