import { Pool } from 'undici';
import { config } from '../config.js';
import { isLegacyCredentialId, resolveLegacyProviderKey } from '../credentials/legacyProviderKey.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com';
const POOL_MIN_TIMEOUT_MS = 130_000;

// Shared connection pool — reuses TCP connections across requests
const pool = new Pool(GEMINI_BASE, {
  connections: 100, // Increased for higher concurrency
  // pipelining 0 disables keep-alive reuse. 1 reuses sockets, one request at a time.
  pipelining: 1,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
  // Baseline backup timers for ordinary requests. Gateway text and streaming calls
  // with an explicit server-owned profile override these per request.
  headersTimeout: Math.max(config.requestTimeoutMs, POOL_MIN_TIMEOUT_MS),
  bodyTimeout: Math.max(config.requestTimeoutMs, POOL_MIN_TIMEOUT_MS),
});

// Undici's header and inter-chunk timers are backup guards, not the policy
// deadline. Flow text and stream calls already have a server-owned 600s
// AbortSignal; a shorter shared pool timer can otherwise terminate them early. Use the
// exact approved profile plus grace, never a caller-supplied user setting.
export function gatewayStreamTransportTimeouts(providerDeadlineMs, signal) {
  if (providerDeadlineMs === undefined) return {};
  if (!(signal instanceof AbortSignal) || !Number.isSafeInteger(providerDeadlineMs) || providerDeadlineMs < 1 || providerDeadlineMs > 600_000) {
    throw new TypeError('Invalid gateway stream deadline');
  }
  const backup = Math.max(config.requestTimeoutMs, POOL_MIN_TIMEOUT_MS, providerDeadlineMs + 10_000);
  return { headersTimeout: backup, bodyTimeout: backup };
}

/**
 * One deadline for a provider call. A caller that passes a signal owns its deadline (the gateway
 * uses the profile's maxProviderMs), so REQUEST_TIMEOUT_MS only applies to callers with no signal.
 */
export function deadlineSignal(timeoutMs, signal) {
  const ms = timeoutMs ?? (signal ? undefined : config.requestTimeoutMs);
  const timeout = ms === undefined ? undefined : AbortSignal.timeout(ms);
  return [signal, timeout].filter(Boolean).reduce((all, one) => (all ? AbortSignal.any([all, one]) : one), undefined);
}

/**
 * Transport settings are created by the server. keyIsMaterial means the
 * caller has already resolved the selected credential to the provider key.
 *
 * @typedef {object} GeminiTransport
 * @property {AbortSignal} [signal]
 * @property {number} [maxResponseBytes]
 * @property {number} [outputDimensionality]
 * @property {boolean} [keyIsMaterial]
 * @property {number} [providerDeadlineMs]
 */

/**
 * Call the Gemini generateContent API.
 *
 * @param {string} key     - API key
 * @param {string} model   - e.g. "gemini-3.1-flash-lite-preview"
 * @param {string} prompt  - user prompt text
 * @param {object} options - optional overrides (temperature, maxOutputTokens, etc.)
 * @param {number} [timeoutMs] - max time for the provider request
 * @param {GeminiTransport} [transport]
 * @returns {{ status: number, data: object, latencyMs: number }}
 * @throws {{ code: 'TIMEOUT' }} on request timeout
 */
export async function generateContent(key, model, prompt, options = {}, timeoutMs, transport) {
  return requestGeminiJson(
    key, `/v1beta/models/${model}:generateContent`, buildRequestBody(prompt, options, model), timeoutMs, transport,
  );
}

async function requestGeminiJson(key, path, body, timeoutMs, { signal, maxResponseBytes, keyIsMaterial, providerDeadlineMs } = {}) {
  if (maxResponseBytes !== undefined && (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1)) {
    throw new TypeError('maxResponseBytes must be a positive safe integer');
  }
  const start = Date.now();
  signal?.throwIfAborted();
  // Only the server-owned gateway profile can override pool backup timers.
  // Legacy callers retain their existing timeout and credential preparation.
  const transportTimeouts = gatewayStreamTransportTimeouts(providerDeadlineMs, signal);
  const providerKey = keyIsMaterial !== true && isLegacyCredentialId(key) ? await resolveLegacyProviderKey(key) : key;
  signal?.throwIfAborted();

  const requestSignal = deadlineSignal(timeoutMs, signal);

  let statusCode, resBody;
  try {
    ({ statusCode, body: resBody } = await pool.request({
      method: 'POST',
      path,
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': providerKey
      },
      body,
      signal: requestSignal,
      ...transportTimeouts,
    }));
  } catch (err) {
    signal?.throwIfAborted();
    if (isTimeoutError(err) || (requestSignal?.aborted && isTimeoutError(requestSignal.reason))) {
      throw providerTimeout(err);
    }
    throw err;
  }

  const bounded = maxResponseBytes !== undefined;
  try {
    const data = bounded ? await readBoundedJson(resBody, maxResponseBytes) : await resBody.json();
    requestSignal?.throwIfAborted();
    return { status: statusCode, data, latencyMs: Date.now() - start };
  } catch (err) {
    if (signal?.aborted) {
      resBody.destroy();
      signal.throwIfAborted();
    }
    if (isTimeoutError(err) || (requestSignal?.aborted && isTimeoutError(requestSignal.reason))) {
      resBody.destroy();
      throw providerTimeout(err);
    }
    if (bounded) resBody.destroy();
    else await resBody.dump().catch(() => {});
    signal?.throwIfAborted();
    if (requestSignal?.aborted && isTimeoutError(requestSignal.reason)) throw providerTimeout(requestSignal.reason);
    return { status: statusCode, data: null, parseError: true, latencyMs: Date.now() - start };
  }
}

function providerTimeout(error) {
  return Object.assign(new Error('Request timed out'), { code: 'TIMEOUT', originalCode: error?.code });
}

/** The Decisions API accepts typed questions and returns a fixed option ID. */
export function requestGeminiDecision(key, payload, { timeoutMs = 8000 } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 8000) {
    throw new TypeError('Decision timeout must be between 1 and 8000 milliseconds');
  }
  return requestGeminiJson(key, '/v1beta/decisions', JSON.stringify(payload), timeoutMs,
    { maxResponseBytes: 64 * 1024, keyIsMaterial: true });
}

async function readBoundedJson(body, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error('Upstream response exceeds its byte limit');
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
  return JSON.parse(text);
}

/**
 * Call the Gemini streamGenerateContent API.
 * Returns the raw undici body stream — caller is responsible for piping/consuming it.
 *
 * @param {GeminiTransport} [transport]
 * @returns {{ status: number, bodyStream: Readable }}
 * @throws {{ code: 'TIMEOUT' }} on timeout
 */
export async function streamGenerateContent(key, model, prompt, options = {}, timeoutMs, { signal, keyIsMaterial, providerDeadlineMs } = {}) {
  const transportTimeouts = gatewayStreamTransportTimeouts(providerDeadlineMs, signal);
  const body = buildRequestBody(prompt, options, model);
  const providerKey = keyIsMaterial !== true && isLegacyCredentialId(key) ? await resolveLegacyProviderKey(key) : key;

  let statusCode, bodyStream;
  try {
    ({ statusCode, body: bodyStream } = await pool.request({
      method: 'POST',
      path: `/v1beta/models/${model}:streamGenerateContent?alt=sse`,
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': providerKey
      },
      body,
      signal: deadlineSignal(timeoutMs, signal),
      ...transportTimeouts,
    }));
  } catch (err) {
    if (signal?.aborted) throw signal.reason;
    if (isTimeoutError(err)) {
      const timeoutErr = new Error('Request timed out');
      timeoutErr.code = 'TIMEOUT';
      timeoutErr.originalCode = err.code;
      throw timeoutErr;
    }
    throw err;
  }

  return { status: statusCode, bodyStream };
}

/**
 * Call the Gemini embedContent API.
 *
 * @param {string} key    - API key
 * @param {string} model  - e.g. "gemini-embedding-2-preview"
 * @param {string} text   - text to embed
 * @param {number} [timeoutMs] - max time for the provider request
 * @param {GeminiTransport} [transport]
 * @returns {{ status: number, data: object, latencyMs: number }}
 * @throws {{ code: 'TIMEOUT' }} on request timeout
 */
export async function embedContent(key, model, text, timeoutMs, transport) {
  const body = JSON.stringify({
    content: { parts: [{ text }] },
    outputDimensionality: transport?.outputDimensionality,
  });
  return requestGeminiJson(key, `/v1beta/models/${model}:embedContent`, body, timeoutMs, transport);
}

/**
 * Call the Gemini batchEmbedContents API.
 *
 * @param {string}   key    - API key
 * @param {string}   model  - e.g. "gemini-embedding-2-preview"
 * @param {string[]} texts  - array of texts to embed
 * @param {number} [timeoutMs] - max time for the provider request
 * @param {GeminiTransport} [transport]
 * @returns {{ status: number, data: object, latencyMs: number }}
 * @throws {{ code: 'TIMEOUT' }} on request timeout
 */
export async function batchEmbedContents(key, model, texts, timeoutMs, transport) {
  // Note: some models require "models/" prefix in the inner request
  const requests = texts.map(text => ({
    model: model.startsWith('models/') ? model : `models/${model}`,
    content: { parts: [{ text }] },
    outputDimensionality: transport?.outputDimensionality,
  }));
  const body = JSON.stringify({ requests });
  return requestGeminiJson(key, `/v1beta/models/${model}:batchEmbedContents`, body, timeoutMs, transport);
}

/**
 * Build the Gemini API request body.
 *
 * Supports:
 *   - Text-only, image-only, or mixed (multimodal) prompts
 *   - System instruction:  options.systemInstruction  (string)
 *   - Conversation history: options.history           (Array<{ role, text }>)
 *   - Thinking budget:      options.thinkingBudget    (integer 0–24576)
 *
 * options.images = Array of:
 *   { type: 'base64', mimeType: 'image/jpeg', data: '<base64-string>' }
 *   { type: 'url',    mimeType: 'image/jpeg', url:  'https://...'    }
 */
/**
 * Call Gemini generateContent with image output modality.
 * Uses the standard generateContent endpoint with responseModalities: ["IMAGE", "TEXT"].
 *
 * @param {string} key     - API key
 * @param {string} model   - e.g. "gemini-2.0-flash-exp"
 * @param {string} prompt  - text prompt for image generation
 * @param {object} options - { aspectRatio }
 * @returns {{ status: number, data: object, latencyMs: number }}
 */
export async function generateImage(key, model, prompt, options = {}, timeoutMs = config.requestTimeoutMs) {
  return requestGeminiJson(key, `/v1beta/models/${model}:generateContent`, JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseModalities: ['IMAGE', 'TEXT'] },
  }), timeoutMs, { signal: options.signal });
}

export function buildRequestBody(prompt, options = {}, model) {
  // ── Build the current user turn ────────────────────────────────────────────
  let parts = [];

  if (options.parts && options.parts.length > 0) {
    parts = options.parts;
  } else {
    if (prompt && prompt.length > 0) {
      parts.push({ text: prompt });
    }

    // File attachments (PDF/video as inline binary, Excel/CSV as extracted text)
    for (const file of options.files ?? []) {
      if (file.type === 'inlineData') {
        parts.push({ inlineData: { mimeType: file.mimeType, data: file.data } });
      } else if (file.type === 'text') {
        parts.push({ text: file.text });
      }
    }

    for (const img of options.images ?? []) {
      if (img.type === 'url') {
        parts.push({ fileData: { mimeType: img.mimeType, fileUri: img.url } });
      } else {
        parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
      }
    }
  }

  if (parts.length === 0) {
    throw new Error('Request must contain at least one text, image, file, or parts entry');
  }

  // ── Assemble contents: prior history turns + current user turn ─────────────
  const contents = [];
  for (const turn of options.history ?? []) {
    // Legacy clients use "function" for tool results. Gemini accepts user/model turns.
    const role = turn.role === 'function' ? 'user' : turn.role;
    if (turn.parts && turn.parts.length > 0) {
      contents.push({ role, parts: turn.parts });
    } else {
      contents.push({ role, parts: [{ text: turn.text || '' }] });
    }
  }
  contents.push({ role: 'user', parts });

  // ── Build the final body ───────────────────────────────────────────────────
  const generationConfig = {
    temperature:     options.temperature     ?? 1,
    maxOutputTokens: options.maxOutputTokens,
    ...options.generationConfig,
  };

  if (options.responseModalities !== undefined) {
    generationConfig.responseModalities = options.responseModalities;
  }
  if (options.speechConfig !== undefined) {
    generationConfig.speechConfig = options.speechConfig;
  }

  // Flash Lite 3.5 rejects zero even for plain text. Honor the client's lowest
  // setting per attempt, since a fallback may support zero but reject MINIMAL.
  if (options.thinkingBudget !== undefined) {
    generationConfig.thinkingConfig = model === 'gemini-3.5-flash-lite' && options.thinkingBudget === 0
      ? { thinkingLevel: 'MINIMAL' }
      : { thinkingBudget: options.thinkingBudget };
  }

  const body = { contents, generationConfig };

  if (options.tools !== undefined) {
    body.tools = options.tools;
  }
  if (options.toolConfig !== undefined) {
    body.toolConfig = options.toolConfig;
  }

  // System instruction — sets model persona/behavior before any user turn
  if (options.systemInstruction) {
    body.systemInstruction = { parts: [{ text: options.systemInstruction }] };
  }

  return JSON.stringify(body);
}

function isTimeoutError(err) {
  return (
    err.name === 'AbortError' ||
    err.name === 'TimeoutError' ||
    err.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    err.code === 'UND_ERR_HEADERS_TIMEOUT' ||
    err.code === 'UND_ERR_BODY_TIMEOUT'
  );
}
