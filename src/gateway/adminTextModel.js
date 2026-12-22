import { getActiveFallbackModels, getDisabledModels, getDecisionModelConfig } from '../redis/modelConfig.js';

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

/** Preserve the deterministic fallback on config outage, but do not expand the
 * eligible pool with owner imports unless the disabled list was verified. */
export async function resolveAdminTextRouting(defaultModel, { getSnapshot = getDecisionModelConfig } = {}) {
  try {
    const result = await getSnapshot();
    if (!Array.isArray(result?.active) || !Array.isArray(result?.disabled)) throw new Error('Invalid model snapshot');
    const disabled = [...new Set(result.disabled)];
    const fallbacks = legacyModelCandidates(result.active, 'text').filter(id => !disabled.includes(id));
    return { fallbacks: fallbacks.length ? fallbacks : disabled.includes(defaultModel) ? [] : [defaultModel], disabled, confirmed:true };
  } catch {
    return { fallbacks:[defaultModel], disabled:[], confirmed:false };
  }
}
