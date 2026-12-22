// Builds provider options for services/gemini.js buildRequestBody from the typed
// request contract. Clients send names only; provider tool config is server-side.

// Shape from the @google/genai Tool type: { googleSearch: {} }.
const PROVIDER_TOOLS = Object.freeze({ google_search: Object.freeze({ googleSearch: Object.freeze({}) }) });

export function emptyTextRecovery(request) {
  // Only an explicitly completed text-only turn is eligible. Never replay a turn with tools or media.
  if (request?.tools?.length || request?.functionDeclarations?.length || request?.images?.length || request?.files?.length ||
      request?.history?.some(turn => turn.toolCalls?.length || turn.toolResults?.length)) return {};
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

// Documented Gemini 3 escape hatch for a function call whose original signature was not kept.
const SKIP_SIGNATURE = 'skip_thought_signature_validator';

// A history turn with tool calls or results becomes provider parts. Plain turns stay { role, text }.
function historyTurn(turn) {
  const { role, text, toolCalls, toolResults } = turn;
  if (toolCalls?.length > 0) {
    return {
      role,
      parts: [
        ...(text ? [{ text }] : []),
        ...toolCalls.map(({ id, name, args, thoughtSignature }, index) => {
          const signature = thoughtSignature ?? (index === 0 ? SKIP_SIGNATURE : undefined);
          return { functionCall: { id, name, args }, ...(signature && { thoughtSignature: signature }) };
        }),
      ],
    };
  }
  if (toolResults?.length > 0) {
    return {
      role,
      parts: [
        ...toolResults.map(({ id, name, result }) => ({ functionResponse: { id, name, response: { result } } })),
        ...(text ? [{ text }] : []),
      ],
    };
  }
  return { role, text };
}

/**
 * `request` holds the extended contract fields. Absent fields add nothing, so a
 * text-only request builds exactly the same options as before.
 */
export function buildProviderOptions({ maxOutputTokens, request = {} }) {
  const {
    systemInstruction, history, images, files, temperature, thinkingBudget, responseFormat, tools, functionDeclarations,
  } = request;
  return {
    ...(maxOutputTokens !== null && { maxOutputTokens }),
    ...(systemInstruction !== undefined && { systemInstruction }),
    ...(history?.length > 0 && { history: history.map(historyTurn) }),
    ...(images?.length > 0 && { images: images.map(({ mimeType, data }) => ({ type: 'base64', mimeType, data })) }),
    ...(files?.length > 0 && { files: files.map(({ mimeType, data }) => ({ type: 'inlineData', mimeType, data })) }),
    ...(temperature !== undefined && { temperature }),
    ...(thinkingBudget !== undefined && { thinkingBudget }),
    ...(responseFormat === 'json' && { generationConfig: { responseMimeType: 'application/json' } }),
    ...((tools?.length > 0 || functionDeclarations?.length > 0) && {
      tools: [
        ...(tools?.length > 0 ? providerTools(tools) : []),
        ...(functionDeclarations?.length > 0
          ? [{ functionDeclarations: functionDeclarations.map(({ name, description, parameters }) => ({ name, description, parameters: structuredClone(parameters) })) }]
          : []),
      ],
    }),
  };
}
