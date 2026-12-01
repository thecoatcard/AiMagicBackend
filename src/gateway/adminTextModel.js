import { getActiveFallbackModels } from '../redis/modelConfig.js';

// Same shape the Gemini adapters accept for a provider model identifier.
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
// Live, speech, image and translation models cannot serve a text chat or generate call.
const NON_TEXT_MODEL = /live|tts|audio|image|translate|embed/i;

/**
 * Picks the provider model behind a text alias from the admin model config: the
 * first active entry of the fallback chain (what the admin Models page calls
 * "Primary"). Any problem reading the config, or no usable entry, returns the
 * server-approved default, so the gateway never depends on Redis being up.
 */
export async function resolveAdminTextModels(defaultModel, { getActive = getActiveFallbackModels } = {}) {
  try {
    const active = await getActive();
    const models = [...new Set(active.filter(model => typeof model === 'string' && MODEL_ID.test(model) && !NON_TEXT_MODEL.test(model)))];
    return models.length ? models : [defaultModel];
  } catch {
    return [defaultModel];
  }
}

export async function resolveAdminTextModel(defaultModel, options) {
  return (await resolveAdminTextModels(defaultModel, options))[0];
}
