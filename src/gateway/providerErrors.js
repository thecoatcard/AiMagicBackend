// Small, body-free view of a provider failure. The adapters call this and keep
// only the returned label. The provider body itself is never logged or returned.

export const PROVIDER_ERROR_CLASS = Object.freeze({
  KEY_LEAKED: 'KEY_LEAKED',
  KEY_PERMISSION: 'KEY_PERMISSION',
  KEY_INVALID: 'KEY_INVALID',
  RATE_LIMITED: 'RATE_LIMITED',
  MODEL_UNSUPPORTED: 'MODEL_UNSUPPORTED',
  OTHER: 'OTHER',
});

const C = PROVIDER_ERROR_CLASS;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const ERROR_BODY_TIMEOUT_MS = 1000;
// ECONNRESET can occur after sending the request but before receiving headers. It is not proof of a connect failure.
const CONNECT_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

function errorText(data) {
  const error = data?.error;
  if (error === null || typeof error !== 'object') return { message: '', reasons: [] };
  const message = typeof error.message === 'string' ? error.message.slice(0, 1000) : '';
  const reasons = Array.isArray(error.details)
    ? error.details.map(detail => (typeof detail?.reason === 'string' ? detail.reason : '')).filter(Boolean)
    : [];
  if (typeof error.status === 'string') reasons.push(error.status);
  return { message, reasons };
}

/**
 * Maps an HTTP status and an already parsed error body to a label.
 * 5xx and unknown shapes are always OTHER, so they never remove a key.
 */
export function classifyProviderError(status, data) {
  if (status === 429) return C.RATE_LIMITED;
  // The key rides in x-goog-api-key, so a 401 is the key itself (for example a deleted service account).
  if (status === 401) return C.KEY_INVALID;
  const { message, reasons } = errorText(data);
  if (status === 403) {
    if (/leaked/i.test(message)) return C.KEY_LEAKED;
    const permission = /permission/i.test(message) || reasons.includes('PERMISSION_DENIED');
    // A denial on a model or resource is not proof that the key itself is bad.
    if (permission && !/models?\/|resource/i.test(message)) return C.KEY_PERMISSION;
    return C.OTHER;
  }
  if (status === 400) {
    if (reasons.includes('API_KEY_INVALID') || /api key (not valid|expired)|invalid api key/i.test(message)) {
      return C.KEY_INVALID;
    }
    if (/(developer|system) instruction|function calling|tool use|not enabled|not supported/i.test(message)) {
      return C.MODEL_UNSUPPORTED;
    }
  }
  return C.OTHER;
}

/**
 * Tells a per-day quota 429 from a per-minute one, so a key that is out for the
 * day is not probed every minute. Anything unclear counts as per-minute.
 */
export function rateLimitScope(data) {
  let text = '';
  try { text = JSON.stringify(data?.error ?? '').slice(0, 4000); } catch { /* unreadable body */ }
  return /PerDay|per day|daily/i.test(text) ? 'day' : 'minute';
}

/**
 * Reads at most a few KiB of an error body and parses it. Returns null on any
 * problem or if the body is slow, so a stuck error body never delays the retry.
 */
export async function readErrorBody(body, timeoutMs = ERROR_BODY_TIMEOUT_MS) {
  let timer;
  const read = (async () => {
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of body) {
        size += chunk.byteLength;
        if (size > MAX_ERROR_BODY_BYTES) return null;
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    } catch {
      return null;
    }
  })();
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); });
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** True for errors raised while connecting, before any response bytes arrived. */
export function isConnectPhaseError(error) {
  const codes = [error?.code, error?.originalCode, error?.cause?.code];
  return codes.some(code => CONNECT_CODES.has(code));
}
