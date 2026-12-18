import { getActiveFallbackModels, getDisabledModels } from '../redis/modelConfig.js';

import { legacyModelCandidates } from './textModelSelection.js';

/**
 * Picks the provider model behind a text alias from the admin model config: the
 * first active entry of the fallback chain (what the admin Models page calls
 * "Primary"). Any problem reading the config, or no usable entry, returns the
 * server-approved default, so the gateway never depends on Redis being up.
 */
export async function resolveAdminTextModels(defaultModel, {
  getActive = getActiveFallbackModels,
  getDisabled = getActive === getActiveFallbackModels ? getDisabledModels : async () => [],
} = {}) {
  try {
    const models = legacyModelCandidates(await getActive(), 'text');
    if (models.length) return models;
    const disabled = await getDisabled();
    return Array.isArray(disabled) && disabled.includes(defaultModel) ? [] : [defaultModel];
  } catch {
    return [defaultModel];
  }
}

export async function resolveAdminTextModel(defaultModel, options) {
  return (await resolveAdminTextModels(defaultModel, options))[0] ?? null;
}
