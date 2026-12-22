// Typed request contract for /v1/ai/generate and /v1/ai/stream (doc 17).
// Pure helpers: shape and hard caps only. Per-profile limits live in capabilityPolicy.js.

const KIB = 1024;
const MIB = 1024 * KIB;

export const GENERATE_INPUT_FIELDS = new Set([
  'text', 'systemInstruction', 'history', 'images', 'files', 'temperature', 'thinkingBudget', 'responseFormat',
  'toolProfile', 'functionDeclarations',
]);

// Structured tool calls (opt-in). Which operations accept them is decided in capabilityPolicy.js.
export const TOOL_PROFILES = Object.freeze(['flow_apps', 'flow_control']);
export const TOOL_LIMITS = Object.freeze({
  maxDeclarations: 16,
  maxSchemaBytes: 8 * KIB,
  maxDescriptionBytes: KIB,
  maxCallsPerTurn: 16,
  maxArgsBytes: 16 * KIB,
  maxResultBytes: 16 * KIB,
  maxIdLength: 128,
  maxSignatureLength: 4 * KIB,
  maxSchemaDepth: 12,
});
export const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

// Default parser bounds. Flow text uses the HTTP body bound for context.
export const CONTRACT_CAPS = Object.freeze({
  systemInstructionBytes: 16 * KIB,
  historyTurns: 100,
  attachmentsPerKind: 16,
  attachmentBytes: 8 * MIB,
  temperatureMax: 2,
  thinkingBudgetMax: 24576,
});

// Inline base64 only. No URL attachments.
export const IMAGE_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
export const FILE_MIME_TYPES = Object.freeze(['application/pdf', 'text/plain']);

const HISTORY_ROLES = new Set(['user', 'model']);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(object, allowed) {
  return Object.keys(object).every(key => allowed.includes(key));
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Shared hard UTF-8 cap, optionally narrowed by a generation profile. */
export function systemInstructionFits(value, maxBytes = CONTRACT_CAPS.systemInstructionBytes) {
  return hasText(value) &&
    Buffer.byteLength(value, 'utf8') <= Math.min(maxBytes, CONTRACT_CAPS.systemInstructionBytes);
}

/** Decoded size of a base64 string, or -1 when it is not strict base64. */
export function decodedBase64Bytes(data) {
  if (typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0 || !BASE64.test(data)) return -1;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

function parseAttachments(list, allowedMimeTypes) {
  if (!Array.isArray(list) || list.length === 0 || list.length > CONTRACT_CAPS.attachmentsPerKind) return null;
  const items = [];
  for (const item of list) {
    if (!isPlainObject(item) || !hasOnlyKeys(item, ['mimeType', 'data']) ||
        !allowedMimeTypes.includes(item.mimeType)) return null;
    const bytes = decodedBase64Bytes(item.data);
    if (bytes < 1 || bytes > CONTRACT_CAPS.attachmentBytes) return null;
    items.push({ mimeType: item.mimeType, data: item.data });
  }
  return items;
}

// JSON size in bytes, or -1 when the value is not plain JSON (functions, cycles, undefined, too deep).
function jsonBytes(value, maxDepth = TOOL_LIMITS.maxSchemaDepth) {
  const seen = new Set();
  function plain(item, depth) {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return true;
    if (typeof item === 'number') return Number.isFinite(item);
    if (typeof item !== 'object' || depth > maxDepth || seen.has(item)) return false;
    seen.add(item);
    const ok = Array.isArray(item) ? item.every(entry => plain(entry, depth + 1))
      : (Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null) &&
        Object.values(item).every(entry => plain(entry, depth + 1));
    seen.delete(item);
    return ok;
  }
  return plain(value, 0) ? Buffer.byteLength(JSON.stringify(value), 'utf8') : -1;
}

function parseToolCalls(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > TOOL_LIMITS.maxCallsPerTurn) return null;
  const calls = [];
  for (const call of list) {
    if (!isPlainObject(call) || !hasOnlyKeys(call, ['id', 'name', 'args', 'thoughtSignature']) ||
        !hasId(call.id) || typeof call.name !== 'string' || !FUNCTION_NAME.test(call.name) ||
        !isPlainObject(call.args)) return null;
    const bytes = jsonBytes(call.args);
    if (bytes < 0 || bytes > TOOL_LIMITS.maxArgsBytes) return null;
    const parsed = { id: call.id, name: call.name, args: call.args };
    if (Object.hasOwn(call, 'thoughtSignature')) {
      if (typeof call.thoughtSignature !== 'string' || call.thoughtSignature.length === 0 ||
          call.thoughtSignature.length > TOOL_LIMITS.maxSignatureLength) return null;
      parsed.thoughtSignature = call.thoughtSignature;
    }
    calls.push(parsed);
  }
  return calls;
}

function parseToolResults(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > TOOL_LIMITS.maxCallsPerTurn) return null;
  const results = [];
  for (const entry of list) {
    if (!isPlainObject(entry) || !hasOnlyKeys(entry, ['id', 'name', 'result']) || !Object.hasOwn(entry, 'result') ||
        !hasId(entry.id) || typeof entry.name !== 'string' || !FUNCTION_NAME.test(entry.name)) return null;
    const bytes = jsonBytes(entry.result);
    if (bytes < 0 || bytes > TOOL_LIMITS.maxResultBytes) return null;
    results.push({ id: entry.id, name: entry.name, result: entry.result });
  }
  return results;
}

function hasId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= TOOL_LIMITS.maxIdLength;
}

function parseHistory(list, providerContext) {
  if (!Array.isArray(list) || list.length === 0 || (!providerContext && list.length > CONTRACT_CAPS.historyTurns)) return null;
  const turns = [];
  for (const turn of list) {
    if (!isPlainObject(turn) || !hasOnlyKeys(turn, ['role', 'text', 'toolCalls', 'toolResults']) ||
        !HISTORY_ROLES.has(turn.role)) return null;
    const hasCalls = Object.hasOwn(turn, 'toolCalls');
    const hasResults = Object.hasOwn(turn, 'toolResults');
    if (!hasCalls && !hasResults) {
      if (!hasText(turn.text)) return null;
      turns.push({ role: turn.role, text: turn.text });
      continue;
    }
    // Tool turns: calls belong to a model turn, results to a user turn, never both. Text is optional.
    if ((hasCalls && hasResults) || (hasCalls && turn.role !== 'model') || (hasResults && turn.role !== 'user')) return null;
    if (Object.hasOwn(turn, 'text') && typeof turn.text !== 'string') return null;
    const parsed = { role: turn.role, text: turn.text ?? '' };
    if (hasCalls) {
      const calls = parseToolCalls(turn.toolCalls);
      if (!calls) return null;
      parsed.toolCalls = calls;
    } else {
      const results = parseToolResults(turn.toolResults);
      if (!results) return null;
      parsed.toolResults = results;
    }
    turns.push(parsed);
  }
  return turns;
}

function parseFunctionDeclarations(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > TOOL_LIMITS.maxDeclarations) return null;
  const names = new Set();
  const declarations = [];
  for (const declaration of list) {
    if (!isPlainObject(declaration) || !hasOnlyKeys(declaration, ['name', 'description', 'parameters']) ||
        typeof declaration.name !== 'string' || !FUNCTION_NAME.test(declaration.name) || names.has(declaration.name) ||
        typeof declaration.description !== 'string' ||
        Buffer.byteLength(declaration.description, 'utf8') > TOOL_LIMITS.maxDescriptionBytes ||
        !isPlainObject(declaration.parameters)) return null;
    const bytes = jsonBytes(declaration.parameters);
    if (bytes < 0 || bytes > TOOL_LIMITS.maxSchemaBytes) return null;
    names.add(declaration.name);
    declarations.push({
      name: declaration.name, description: declaration.description, parameters: structuredClone(declaration.parameters),
    });
  }
  return declarations;
}

/**
 * Validates and copies the generate/stream `input`. Returns null for anything
 * unknown or malformed. Only listed fields are copied (nothing is passed through).
 */
export function parseGenerateInput(input, { providerContext = false } = {}) {
  if (!isPlainObject(input) || !Object.keys(input).every(key => GENERATE_INPUT_FIELDS.has(key))) return null;
  if (!hasText(input.text)) return null;
  const parsed = { text: input.text };

  if (Object.hasOwn(input, 'systemInstruction')) {
    if (providerContext ? !hasText(input.systemInstruction) : !systemInstructionFits(input.systemInstruction)) return null;
    parsed.systemInstruction = input.systemInstruction;
  }
  if (Object.hasOwn(input, 'history')) {
    const history = parseHistory(input.history, providerContext);
    if (!history) return null;
    parsed.history = history;
  }
  if (Object.hasOwn(input, 'images')) {
    const images = parseAttachments(input.images, IMAGE_MIME_TYPES);
    if (!images) return null;
    parsed.images = images;
  }
  if (Object.hasOwn(input, 'files')) {
    const files = parseAttachments(input.files, FILE_MIME_TYPES);
    if (!files) return null;
    parsed.files = files;
  }
  if (Object.hasOwn(input, 'temperature')) {
    const value = input.temperature;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > CONTRACT_CAPS.temperatureMax) return null;
    parsed.temperature = value;
  }
  if (Object.hasOwn(input, 'thinkingBudget')) {
    const value = input.thinkingBudget;
    if (!Number.isInteger(value) || value < 0 || value > CONTRACT_CAPS.thinkingBudgetMax) return null;
    parsed.thinkingBudget = value;
  }
  if (Object.hasOwn(input, 'responseFormat')) {
    if (input.responseFormat !== 'json') return null;
    parsed.responseFormat = 'json';
  }
  // The profile and the declarations only make sense together. History tool turns need both.
  const hasProfile = Object.hasOwn(input, 'toolProfile');
  const hasDeclarations = Object.hasOwn(input, 'functionDeclarations');
  if (hasProfile !== hasDeclarations) return null;
  if (hasProfile) {
    if (!TOOL_PROFILES.includes(input.toolProfile)) return null;
    const declarations = parseFunctionDeclarations(input.functionDeclarations);
    if (!declarations) return null;
    parsed.toolProfile = input.toolProfile;
    parsed.functionDeclarations = declarations;
  } else if (parsed.history?.some(turn => turn.toolCalls || turn.toolResults)) {
    return null;
  }
  return parsed;
}
