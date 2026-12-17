// Only explicit, single response modalities are evidence. Historical/default,
// combined and unsupported modes remain unclassified; this never inspects input.
export function requestedLegacyModality(modalities) {
  if (!Array.isArray(modalities) || modalities.length !== 1) return undefined;
  return modalities[0] === 'AUDIO' ? 'audio' : modalities[0] === 'TEXT' ? 'text' : undefined;
}
