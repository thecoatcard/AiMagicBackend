// Builds provider options for services/gemini.js buildRequestBody from the typed
// request contract. Clients send names only; provider tool config is server-side.

// Shape from the @google/genai Tool type: { googleSearch: {} }.
const PROVIDER_TOOLS = Object.freeze({ google_search: Object.freeze({ googleSearch: Object.freeze({}) }) });

export function emptyTextRecovery(request) {
  // Only an explicitly completed text-only turn is eligible. Never replay a turn with tools or media.
  if (request?.tools?.length || request?.images?.length || request?.files?.length) return {};
  return { retryable: true, retryReason: 'empty_text' };
}

export function isMappedTool(name) {
  return Object.hasOwn(PROVIDER_TOOLS, name);
}

function providerTools(names) {
  return names.map(name => {
    if (!isMappedTool(name)) throw new TypeError('Unknown gateway tool');
    return structuredClone(PROVIDER_TOOLS[name]);
  });
}

/**
 * `request` holds the extended contract fields. Absent fields add nothing, so a
 * text-only request builds exactly the same options as before.
 */
export function buildProviderOptions({ maxOutputTokens, request = {} }) {
  const { systemInstruction, history, images, files, temperature, thinkingBudget, responseFormat, tools } = request;
  return {
    ...(maxOutputTokens !== null && { maxOutputTokens }),
    ...(systemInstruction !== undefined && { systemInstruction }),
    ...(history?.length > 0 && { history: history.map(({ role, text }) => ({ role, text })) }),
    ...(images?.length > 0 && { images: images.map(({ mimeType, data }) => ({ type: 'base64', mimeType, data })) }),
    ...(files?.length > 0 && { files: files.map(({ mimeType, data }) => ({ type: 'inlineData', mimeType, data })) }),
    ...(temperature !== undefined && { temperature }),
    ...(thinkingBudget !== undefined && { thinkingBudget }),
    ...(responseFormat === 'json' && { generationConfig: { responseMimeType: 'application/json' } }),
    ...(tools?.length > 0 && { tools: providerTools(tools) }),
  };
}
