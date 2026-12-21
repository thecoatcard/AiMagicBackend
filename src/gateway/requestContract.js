// Typed request contract for /v1/ai/generate and /v1/ai/stream (doc 17).
// Pure helpers: shape and hard caps only. Per-profile limits live in capabilityPolicy.js.

const KIB = 1024;
const MIB = 1024 * KIB;

export const GENERATE_INPUT_FIELDS = new Set([
  'text', 'systemInstruction', 'history', 'images', 'files', 'temperature', 'thinkingBudget', 'responseFormat',
]);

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

function parseHistory(list, providerContext) {
  if (!Array.isArray(list) || list.length === 0 || (!providerContext && list.length > CONTRACT_CAPS.historyTurns)) return null;
  const turns = [];
  for (const turn of list) {
    if (!isPlainObject(turn) || !hasOnlyKeys(turn, ['role', 'text']) ||
        !HISTORY_ROLES.has(turn.role) || !hasText(turn.text)) return null;
    turns.push({ role: turn.role, text: turn.text });
  }
  return turns;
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
  return parsed;
}
