import { randomUUID, createHash } from 'crypto';
import { config } from '../config.js';
import { observeRetrievalEfficiency } from '../gateway/retrievalEfficiencyShadow.js';
import { getKey, returnKey, cooldownKey, disableKey, recordKeySuccess, recordKeyFailure, isPoolExhausted, classifyKeyFailure } from '../redis/keyPool.js';
import { isCredentialError, settleCredentialError, CREDENTIALS_UNAVAILABLE_CODE, CREDENTIALS_UNAVAILABLE_MESSAGE } from '../credentials/credentialFailure.js';
import { generateContent, embedContent, batchEmbedContents, generateImage } from './gemini.js';
import { recordSuccess, recordFailure, getBestModel } from '../redis/modelHealth.js';
import { ALL_SUPPORTED_MODELS, getActiveFallbackModels, getImageModels } from '../redis/modelConfig.js';
import { logRequest, logError } from '../db/logger.js';
import { LEGACY_REQUEST_OPERATIONS } from '../db/legacyRequestOperations.js';
import { requestedLegacyModality } from '../db/legacyRequestModality.js';
import { hasNativeSignedHistory, legacyGenerationFamily, legacyModelCandidates } from '../gateway/textModelSelection.js';
import { notifyAdminNoKeys } from './notifications.js';
import { recordFailureRateTick, isHivemindRuntimeEnabled } from '../redis/systemConfig.js';
import { isHivemindEnabled, retrieveContext, storeContext, buildContextPrefix } from './hivemind.js';
import { getRedis } from '../redis/client.js';
import {
  requestsTotal,
  requestDuration,
  retriesTotal,
  keyCooldownsTotal,
  model503Total,
  modelTimeoutsTotal,
  hivemindEmbeddingsTotal,
} from '../metrics/index.js';

const logGenerationRequest = entry => logRequest({ ...entry, operation: LEGACY_REQUEST_OPERATIONS.GENERATION });
const logEmbeddingRequest = entry => logRequest({ ...entry, operation: LEGACY_REQUEST_OPERATIONS.EMBEDDING });

// Error-type-specific cooldown durations
const COOLDOWN_429 = config.cooldownMs * 2;       // 429 rate limit → longer cooldown (2x)
const COOLDOWN_503 = Math.round(config.cooldownMs * 0.5); // 503 server error → shorter cooldown (0.5x)
const COOLDOWN_DEFAULT = config.cooldownMs;        // Default cooldown

export function maskKey(key) {
  if (!key || key.length <= 8) return '****';
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 6);
  return key.slice(0, 4) + '…' + hash + '…' + key.slice(-4);
}

const GENERATE_FINISH_REASONS = new Set([
  'STOP', 'MAX_TOKENS', 'SAFETY', 'RECITATION', 'LANGUAGE', 'OTHER',
  'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'MALFORMED_FUNCTION_CALL', 'MALFORMED_RESPONSE',
  'IMAGE_SAFETY', 'UNEXPECTED_TOOL_CALL', 'TOO_MANY_TOOL_CALLS',
  'MISSING_THOUGHT_SIGNATURE', 'NO_IMAGE', 'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_OTHER', 'IMAGE_RECITATION',
]);
const GENERATE_BLOCK_REASONS = new Set([
  'SAFETY', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'IMAGE_SAFETY', 'JAILBREAK',
]);

function generateFinishReason(data, candidate) {
  const block = data?.promptFeedback?.blockReason;
  if (GENERATE_BLOCK_REASONS.has(block)) return `BLOCKED:${block}`;
  const reason = candidate?.finishReason;
  if (typeof reason !== 'string' || !reason || reason === 'FINISH_REASON_UNSPECIFIED') return undefined;
  // Unknown explicit terminal reasons are not equivalent to legacy omission.
  return GENERATE_FINISH_REASONS.has(reason) ? reason : 'OTHER';
}

function publicGenerateUsage(data) {
  const metadata = data?.usageMetadata;
  const entries = ['promptTokenCount', 'candidatesTokenCount', 'responseTokenCount', 'thoughtsTokenCount',
    'cachedContentTokenCount', 'toolUsePromptTokenCount', 'totalTokenCount']
    .filter(key => Number.isSafeInteger(metadata?.[key]) && metadata[key] >= 0)
    .map(key => [key, metadata[key]]);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function publicGenerateParts(parts, { includeCalls, signatureAllowed }) {
  return parts.flatMap(part => {
    if (!part || part.thought || part.inlineData) return [];
    const signature = signatureAllowed && typeof part.thoughtSignature === 'string'
      && part.thoughtSignature.length > 0 && part.thoughtSignature.length <= 65_536
      ? { thoughtSignature: part.thoughtSignature } : {};
    const call = part.functionCall;
    if (call) {
      if (!includeCalls || typeof call.name !== 'string' || !call.name.trim()) return [];
      return [{
        functionCall: {
          name: call.name,
          ...(typeof call.id === 'string' && call.id ? { id: call.id } : {}),
          // Keep invalid args invalid for the client's existing tool-call guard.
          ...(Object.hasOwn(call, 'args') ? { args: call.args } : {}),
        },
        ...signature,
      }];
    }
    return typeof part.text === 'string' && part.text ? [{ text: part.text, ...signature }] : [];
  });
}

const OUTPUT_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_OUTPUT_IMAGES = 16;
const MAX_OUTPUT_IMAGE_CHARS = 16 * 1024 * 1024;

function collectImages(parts) {
  const images = [];
  let encodedChars = 0;
  for (const part of parts) {
    if (part?.thought) continue;
    const { mimeType, data } = part?.inlineData ?? {};
    if (!OUTPUT_IMAGE_MIME_TYPES.has(mimeType)) continue;
    if (typeof data !== 'string' || data.length === 0 || data.length > MAX_OUTPUT_IMAGE_CHARS - encodedChars ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || images.length === MAX_OUTPUT_IMAGES) return [];
    const canonical = Buffer.from(data, 'base64').toString('base64');
    if (!canonical || (data !== canonical && data !== canonical.replace(/=+$/, ''))) return [];
    encodedChars += canonical.length;
    if (encodedChars > MAX_OUTPUT_IMAGE_CHARS) return [];
    images.push({ mimeType, data: canonical });
  }
  return images;
}

// Bound additional multipart representation and decoding work without changing the legacy first-part field.
const MAX_AUDIO_PARTS = 64;
const MAX_AUDIO_BASE64 = 23_040_000; // 180s of mono PCM16 at up to 48 kHz
const MAX_AUDIO_MIME_BYTES = 256;

function collectAudio(parts) {
  const audioParts = [];
  let first;
  let encodedBytes = 0;
  for (const part of parts) {
    if (part?.thought === true) continue;
    const { data, mimeType } = part?.inlineData ?? {};
    if (typeof mimeType !== 'string' || !/^audio\//i.test(mimeType) || typeof data !== 'string' || !data.length) continue;
    const audioPart = { data, mimeType };
    first ??= audioPart;
    encodedBytes += data.length;
    if (audioParts.length === MAX_AUDIO_PARTS || (audioParts.length &&
        (encodedBytes > MAX_AUDIO_BASE64 || Buffer.byteLength(first.mimeType) > MAX_AUDIO_MIME_BYTES ||
         Buffer.byteLength(mimeType) > MAX_AUDIO_MIME_BYTES))) {
      // Never expose a bounded prefix as a complete multipart answer; old clients retain first-part compatibility.
      return { audio: first.data, mimeType: first.mimeType, audioParts: [], audioPartsIncomplete: true };
    }
    audioParts.push(audioPart);
  }
  if (!first) return { audio: null, mimeType: null };
  const legacy = { audio: first.data, mimeType: first.mimeType };
  if (audioParts.length === 1) return legacy;

  if (/^audio\/(?:pcm|l16)(?:;|$)/i.test(first.mimeType) &&
      audioParts.every(part => part.mimeType === first.mimeType)) {
    const decoded = audioParts.map(({ data }) => {
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
      const bytes = Buffer.from(data, 'base64');
      const canonical = bytes.toString('base64');
      return bytes.length && bytes.length % 2 === 0 &&
        (data === canonical || data === canonical.replace(/=+$/, '')) ? bytes : null;
    });
    if (decoded.every(Boolean)) return { audio: Buffer.concat(decoded).toString('base64'), mimeType: first.mimeType };
  }
  // The additive list repeats the legacy first part on the wire.
  if (encodedBytes + first.data.length > MAX_AUDIO_BASE64) {
    return { ...legacy, audioParts: [], audioPartsIncomplete: true };
  }
  return { ...legacy, audioParts };
}

// A bare INVALID_ARGUMENT can mean model capability or a credential. Only
// structured validation of portable text/role fields proves a request input error.
const PORTABLE_INPUT_FIELDS = /^(?:contents\[\d+\]\.(?:role|parts\[\d+\]\.text)|(?:system_instruction|systemInstruction)\.parts\[\d+\]\.text)$/;
function isTypedGenerateInputRejection(result) {
  const error = result.data?.error;
  if (result.status !== 400 || error?.status !== 'INVALID_ARGUMENT' || !Array.isArray(error.details)) return false;
  const errors = error.details.filter(detail => detail?.['@type'] === 'type.googleapis.com/google.rpc.BadRequest');
  return errors.length > 0 &&
    error.details.every(detail => detail?.['@type'] === 'type.googleapis.com/google.rpc.BadRequest'
      || detail?.['@type'] === 'type.googleapis.com/google.rpc.RequestInfo') &&
    errors.every(detail => Array.isArray(detail.fieldViolations) && detail.fieldViolations.length > 0 &&
      detail.fieldViolations.every(violation =>
        typeof violation?.field === 'string' && PORTABLE_INPUT_FIELDS.test(violation.field)));
}

function getKeyBefore(deadline, signal) {
  const remaining = deadline - Date.now();
  if (signal?.aborted || remaining <= 0) {
    return Promise.resolve({ cause: signal?.aborted ? 'cancelled' : 'deadline' });
  }
  return new Promise((resolve, reject) => {
    let ended = false;
    const clear = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    };
    const stop = cause => {
      if (ended) return;
      ended = true;
      clear();
      resolve({ cause });
    };
    const cancel = () => stop('cancelled');
    const timer = setTimeout(() => stop('deadline'), remaining);
    signal?.addEventListener('abort', cancel, { once: true });
    Promise.resolve().then(() => ended ? null : getKey()).then(key => {
      if (ended) {
        // Redis may have acquired the key even though the caller stopped waiting.
        if (key) void Promise.resolve().then(() => returnKey(key)).catch(() => {});
        return;
      }
      ended = true;
      clear();
      resolve({ key });
    }, error => {
      if (ended) return;
      ended = true;
      clear();
      reject(error);
    });
  });
}

/**
 * Core generate-with-retry logic shared by the HTTP route and BullMQ worker.
 *
 * Model selection strategy:
 *  - User specifies model  → try it first; on timeout/503 fall back to the
 *    configured fallback chain (even if the model isn't in it).
 *  - A native signed history can use only its explicit eligible model.
 *  - User omits model      → pick the healthiest model in the fallback chain.
 *
 * The fallback chain is admin-configurable via PATCH /v1/models/config.
 *
 * ## Retry / failure policy
 * | Status / condition          | Action                                         |
 * |-----------------------------|------------------------------------------------|
 * | 200 + usable content        | Return success                                 |
 * | 200 + empty content         | Return EMPTY_RESPONSE (502) — no retry         |
 * | Non-JSON response           | Switch model, retry                            |
 * | 429 (< 3 per model)         | Cooldown key, rotate key, same model           |
 * | 429 (≥ 3 per model)         | Cooldown key, switch model                     |
 * | 401 / 403 (key error)       | Disable key, rotate key (classifyKeyFailure)   |
 * | 400 / 404                   | Switch model (model-capability mismatch)       |
 * | 500 / 502 / 503 / 504       | Switch model                                   |
 * | TIMEOUT                     | Switch model                                   |
 * | Wall-clock deadline reached | Return DEADLINE_EXCEEDED (503)                 |
 * | Retries exhausted           | Return RETRIES_EXHAUSTED (503)                 |
 * | Other status code           | Return immediately (no retry)                  |
 */
export async function runGenerate({ prompt, model, options = {}, requestId, userEmail, signal, observeFirstProviderStatus } = {}) {
  const reqId = requestId ?? randomUUID();
  const wallStart = Date.now();
  const deadline = Date.now() + config.maxRetryWallMs;
  const modality = requestedLegacyModality(options.responseModalities);
  const logGenerationRequest = entry => logRequest({ ...entry, operation: LEGACY_REQUEST_OPERATIONS.GENERATION, ...(modality && { requested_modality: modality }) });
  const finishCancelled = (selectedModel = model, keyMasked = null, retries = 0) => {
    logGenerationRequest({ request_id: reqId, model: selectedModel, api_key_masked: keyMasked,
      latency_ms: Date.now() - wallStart, status: 'cancelled', retries,
      prompt_length: prompt?.length ?? 0, user_email: userEmail });
    return { error: 'The request was cancelled', code: 'REQUEST_CANCELLED', request_id: reqId, httpStatus: 499 };
  };
  if (signal?.aborted) return finishCancelled();
  const nativeSigned = hasNativeSignedHistory(options.history);
  if (nativeSigned && (!model ||
    (!ALL_SUPPORTED_MODELS.includes(model) && !(await getActiveFallbackModels()).includes(model)))) {
    return {
      error: 'Native signed history requires an explicit supported model',
      code: 'SIGNED_HISTORY_MODEL_REQUIRED',
      request_id: reqId,
      httpStatus: 400,
    };
  }

  // ── Hivemind: retrieve relevant prior context for this user ────────────
  const hivemindRuntimeOn = Boolean(userEmail && prompt && isHivemindEnabled()) &&
    await isHivemindRuntimeEnabled().catch(() => false);
  if (signal?.aborted) return finishCancelled();
  if (hivemindRuntimeOn) {
    try {
      const embedResult = await _embedForHivemind(prompt);
      if (signal?.aborted) return finishCancelled();
      if (embedResult) {
        const snippets = await retrieveContext(userEmail, embedResult);
        const prefix = buildContextPrefix(snippets);
        if (prefix) {
          options.systemInstruction = options.systemInstruction
            ? `${prefix}\n\n---\n\n${options.systemInstruction}`
            : prefix;
        }
      }
    } catch (err) {
      // Non-critical — proceed without hivemind context
      console.warn('[Hivemind] retrieve failed:', err.message);
    }
  }

  if (signal?.aborted) return finishCancelled();

  // No other model may see this signed history. Existing same-model key retries
  // are independent of this fallback sequence.
  const family = legacyGenerationFamily(options.responseModalities);
  const fallbackModels = nativeSigned ? [model] : legacyModelCandidates(
    family === 'image' ? await getImageModels() : await getActiveFallbackModels(), family, options);
  const triedModels = new Set();
  async function nextFallback(prioritizeConfiguredOrder = false) {
    const remaining = fallbackModels.filter(candidate => !triedModels.has(candidate));
    if (!remaining.length) return null;
    if (prioritizeConfiguredOrder) return remaining[0];
    // A ranking result is advisory: it cannot introduce or repeat a model.
    const selected = await getBestModel(remaining);
    return remaining.includes(selected) ? selected : null;
  }

  // Explicitly approved models still take precedence over automatic ranking.
  let currentModel = model ?? await nextFallback();
  if (signal?.aborted) return finishCancelled(currentModel);

  // Short-circuit: admin may have removed every fallback model AND the caller
  // omitted `model`. Without this guard the loop would call generateContent()
  // with `null` and surface confusing upstream errors.
  if (!currentModel) {
    return { error: 'No models available', code: 'NO_MODELS', request_id: reqId, httpStatus: 503 };
  }

  let lastError = null;
  let retries = 0;
  let lastKeyMasked = null;
  let model429Count = 0; // Consecutive 429 tracking for currentModel
  let deadlineExceeded = false;
  let providerAttempts = 0;
  let typedInputRejections = 0;
  let recoveredEmpty = false;
  const plainTextOnly = !nativeSigned && typeof prompt === 'string' && Boolean(prompt.trim()) &&
    !options.parts?.length && !options.tools?.length && !options.toolConfig && !options.files?.length && !options.images?.length &&
    !options.history?.some(turn => turn?.role === 'function' || turn?.parts?.length) &&
    (!options.responseModalities || options.responseModalities.every(type => type === 'TEXT'));

  for (let attempt = 0; attempt < config.maxRetries; attempt++) {
    if (signal?.aborted) return finishCancelled(currentModel, lastKeyMasked, retries);
    if (attempt > 0) retries++;

    // Wall-clock deadline guard: abort before starting a new attempt if time is up
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      deadlineExceeded = true;
      break;
    }
    // Circuit breaker: fast-fail if pool is completely exhausted
    const exhausted = attempt > 0 && await isPoolExhausted();
    if (signal?.aborted) return finishCancelled(currentModel, lastKeyMasked, retries);
    if (exhausted) {
      logGenerationRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: prompt?.length ?? 0, user_email: userEmail });
      requestsTotal.inc({ model: currentModel ?? 'unknown', status: 'pool_exhausted' });
      notifyAdminNoKeys();
      return { error: 'Key pool exhausted — all keys in cooldown', code: 'POOL_EXHAUSTED', request_id: reqId, httpStatus: 503 };
    }

    const { key, cause } = await getKeyBefore(deadline, signal);
    if (cause === 'cancelled' || signal?.aborted) {
      if (key) await returnKey(key);
      return finishCancelled(currentModel, key ? maskKey(key) : lastKeyMasked, retries);
    }
    const providerBudget = deadline - Date.now();
    if (cause === 'deadline' || providerBudget <= 0) {
      if (key) await returnKey(key);
      deadlineExceeded = true;
      break;
    }
    const effectiveTimeoutMs = Math.min(config.requestTimeoutMs, providerBudget);
    if (!key) {
      logGenerationRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: prompt?.length ?? 0, user_email: userEmail });
      requestsTotal.inc({ model: currentModel ?? 'unknown', status: 'no_keys' });
      notifyAdminNoKeys();
      return { error: 'No API keys available', code: 'NO_KEYS', request_id: reqId, httpStatus: 503 };
    }
    lastKeyMasked = maskKey(key);

    let result;
    providerAttempts++;
    triedModels.add(currentModel);
    try {
      result = signal
        ? await generateContent(key, currentModel, prompt, options, effectiveTimeoutMs, { signal })
        : await generateContent(key, currentModel, prompt, options, effectiveTimeoutMs);
    } catch (err) {
      if (signal?.aborted) {
        await returnKey(key);
        return finishCancelled(currentModel, lastKeyMasked, retries);
      }
      if (isCredentialError(err)) {
        if (await settleCredentialError(key, err) === 'skip') continue;
        logError({ type: 'credential', model: currentModel, key_masked: lastKeyMasked, message: err.code });
        logGenerationRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: prompt?.length ?? 0, user_email: userEmail });
        requestsTotal.inc({ model: currentModel, status: 'error' });
        return { error: CREDENTIALS_UNAVAILABLE_MESSAGE, code: CREDENTIALS_UNAVAILABLE_CODE, request_id: reqId, httpStatus: 503 };
      }
      await returnKey(key);

      if (err.code === 'TIMEOUT') {
        await recordFailure(currentModel, 'timeout');
        logError({ type: 'timeout', model: currentModel, key_masked: lastKeyMasked, message: err.message });
        modelTimeoutsTotal.inc({ model: currentModel });
        recordFailureRateTick().catch(() => {});
        lastError = 'timeout';

        if (attempt + 1 >= config.maxRetries) break;
        const nextModel = await nextFallback(true);
        if (!nextModel) break;
        currentModel = nextModel;
        model429Count = 0;
        continue;
      }

      await recordFailure(currentModel, 'other');
      logError({ type: 'other', model: currentModel, key_masked: lastKeyMasked, message: err.message });
      logGenerationRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: prompt?.length ?? 0, user_email: userEmail });
      requestsTotal.inc({ model: currentModel, status: 'error' });
      return { error: err.message, code: 'UPSTREAM_ERROR', request_id: reqId, httpStatus: 502 };
    }

    if (signal?.aborted) {
      await returnKey(key);
      return finishCancelled(currentModel, lastKeyMasked, retries);
    }

    try { if (providerAttempts === 1) observeFirstProviderStatus?.(result?.status); }
    catch { /* Shadow observations never change generation or retries. */ }

    // Non-JSON upstream response: treat as a transient model-level error and switch model
    if (result.parseError) {
      await returnKey(key);
      await recordFailure(currentModel, 'other');
      logError({ type: 'parse_error', model: currentModel, key_masked: lastKeyMasked, message: 'Non-JSON upstream response' });
      recordFailureRateTick().catch(() => {});
      lastError = 'parse_error';
      if (attempt + 1 >= config.maxRetries) break;
      const nextModel = await nextFallback();
      if (!nextModel) break;
      currentModel = nextModel;
      model429Count = 0;
      continue;
    }

    if (result.status === 200) {
      await returnKey(key);
      const measureResult = () => {
        requestDuration.observe({ model: currentModel }, Date.now() - wallStart);
        if (retries > 0) retriesTotal.inc({ model: currentModel }, retries);
      };
      const candidate = result.data?.candidates?.[0];
      const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
      const finishReason = generateFinishReason(result.data, candidate);
      const malformed = finishReason === 'MALFORMED_FUNCTION_CALL' || finishReason === 'MALFORMED_RESPONSE';
      const includeCalls = finishReason === undefined || finishReason === 'STOP';
      const gemma = currentModel.startsWith('gemma-4');
      let visibleParts = publicGenerateParts(malformed ? [] : parts, {
        includeCalls,
        signatureAllowed: !gemma && (finishReason === undefined || finishReason === 'STOP'),
      });
      let responseText = visibleParts.map(p => p.text ?? '').join('');

      const audioResponse = collectAudio(malformed ? [] : parts);
      const audioData = audioResponse.audio;
      const images = includeCalls && options.responseModalities?.includes('IMAGE') ? collectImages(parts) : [];

      const functionCalls = visibleParts.flatMap(p => p.functionCall ? [p.functionCall] : []);

      if (gemma) {
        responseText = responseText.replace(/(?:<\|channel>thought|<(?:think|thought)>)[\s\S]*?(?:<channel\|>|<\/(?:think|thought)>|$)/gi, '').trim();
        // Never expose Gemma's inline thought markup through the additive field.
        visibleParts = [
          ...(responseText ? [{ text: responseText }] : []),
          ...visibleParts.filter(p => p.functionCall),
        ];
      }

      // Detect empty response: provider returned 200 but no usable content
      if (!responseText.trim() && !audioData && images.length === 0 && functionCalls.length === 0) {
        const failedUsage = publicGenerateUsage(result.data);
        const confirmedEmptyText = finishReason === 'STOP' && !result.data?.promptFeedback?.blockReason &&
          (candidate?.content?.parts == null || Array.isArray(candidate.content.parts)) && parts.every(part => part?.thought === true || (typeof part?.text === 'string' && !part.text.trim() && !part.inlineData && !part.functionCall));
        if (plainTextOnly && confirmedEmptyText && !recoveredEmpty && attempt + 1 < config.maxRetries &&
            Date.now() < deadline && !signal?.aborted) {
          const nextModel = await nextFallback(true);
          if (nextModel && Date.now() < deadline && !signal?.aborted) {
            recoveredEmpty = true;
            logError({ type: 'empty_response_retry', request_id: reqId, model: currentModel, key_masked: lastKeyMasked,
              ...(failedUsage && { usage_metadata: failedUsage }) });
            currentModel = nextModel;
            model429Count = 0;
            continue;
          }
        }
        measureResult();
        const status = malformed ? 'error' : 'empty';
        logError({ type: malformed ? 'malformed_response' : 'empty_response', model: currentModel, key_masked: lastKeyMasked, message: 'Provider returned 200 with no usable content' });
        logGenerationRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: result.latencyMs, status, retries, prompt_length: prompt?.length ?? 0, user_email: userEmail, ...(failedUsage && { usage_metadata: failedUsage }) });
        requestsTotal.inc({ model: currentModel, status });
        return {
          error: 'Provider returned no content',
          code: malformed ? finishReason : 'EMPTY_RESPONSE',
          ...(finishReason ? { finishReason } : {}),
          ...(malformed && failedUsage ? { usageMetadata: failedUsage } : {}),
          request_id: reqId,
          httpStatus: 502,
        };
      }

      measureResult();
      await recordSuccess(currentModel, result.latencyMs);
      recordKeySuccess(lastKeyMasked).catch(() => {});
      model429Count = 0; // Success -> reset counter
      logGenerationRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: result.latencyMs, status: 'success', retries, prompt_length: prompt?.length ?? 0, usage_metadata: result.data?.usageMetadata, user_email: userEmail });
      requestsTotal.inc({ model: currentModel, status: 'success' });

      if (hivemindRuntimeOn && isHivemindEnabled() && userEmail && prompt && (responseText || audioData || functionCalls.length > 0)) {
        const snippet = prompt.slice(0, 200) + '\n---\n' + (responseText || (functionCalls.length > 0 ? '[Function Call]' : '[Audio response]')).slice(0, 300);
        // Idempotency guard: BullMQ retries can dispatch the same logical
        // request twice. SET-NX on requestId prevents duplicate hivemind
        // entries (different UUIDs but identical content) for the same reqId.
        (async () => {
          if (reqId) {
            try {
              const guardKey = `hm:store_guard:${reqId}`;
              const acquired = await getRedis().set(guardKey, '1', 'EX', 600, 'NX');
              if (acquired !== 'OK') return; // already stored for this requestId
            } catch { /* Redis unreachable — degrade gracefully and proceed */ }
          }
          _embedAndStore(userEmail, snippet).catch(() => {});
        })();
      }

      return {
        text: responseText,
        ...audioResponse,
        ...(images.length > 0 && { images }),
        functionCalls: functionCalls.length > 0 ? functionCalls : null,
        ...(visibleParts.length ? { parts: visibleParts } : {}),
        ...(finishReason ? { finishReason } : {}),
        model: currentModel,
        usageMetadata: result.data?.usageMetadata,
        request_id: reqId,
        retries,
        latency_ms: result.latencyMs,
      };
    }

    if (result.status === 429) {
      model429Count++;
      recordKeyFailure(lastKeyMasked).catch(() => {});
      if (model429Count < 3) {
        await cooldownKey(key, COOLDOWN_429, '429_rate_limit');
        logError({ type: '429', model: currentModel, key_masked: lastKeyMasked, message: `Rate limit hit ${model429Count}/3` });
        keyCooldownsTotal.inc();
        recordFailureRateTick().catch(() => {});
        lastError = '429';
        continue; // Try same model with different key
      }
      // Hit 3 times -> Fall through to model switching logic
      logError({ type: '429_EXHAUSTED', model: currentModel, key_masked: lastKeyMasked, message: 'Rate limit hit 3 times, switching model' });
      await cooldownKey(key, COOLDOWN_429, '429_exhausted'); // Still cooldown the key that triggered it
    }

    const keyFailure = classifyKeyFailure(result);
    if (keyFailure) {
      await disableKey(key, keyFailure);
      if (result.status !== 429) recordKeyFailure(lastKeyMasked).catch(() => {});
      logError({ type: keyFailure, model: currentModel, key_masked: lastKeyMasked, message: `Status ${result.status}: credential rejected` });
      recordFailureRateTick().catch(() => {});
      lastError = keyFailure;
      continue;
    }

    // Handle 5xx and explicit 4xx switches (400, 404)
    if ([500, 502, 503, 504, 400, 404].includes(result.status) || (result.status === 429 && model429Count >= 3)) {
      if (result.status !== 429) {
        await returnKey(key);
        recordKeyFailure(lastKeyMasked).catch(() => {});
      }
      if (isTypedGenerateInputRejection(result)) typedInputRejections++;

      const type = String(result.status);
      await recordFailure(currentModel, result.status >= 500 ? '503' : 'other');
      logError({ type, model: currentModel, key_masked: lastKeyMasked });
      if (result.status === 503) model503Total.inc({ model: currentModel });
      recordFailureRateTick().catch(() => {});
      lastError = type;

      if (attempt + 1 >= config.maxRetries) break;
      const nextModel = await nextFallback();
      if (!nextModel) break;
      currentModel = nextModel;
      model429Count = 0; // Reset counter for new model
      continue;
    }

    // Other API error (400, 404, etc.) — return immediately, no retry
    await returnKey(key);
    await recordFailure(currentModel, 'other');
    logError({ type: String(result.status), model: currentModel, key_masked: lastKeyMasked, message: result.data?.error?.message });
    logGenerationRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: result.latencyMs ?? 0, status: 'error', retries, prompt_length: prompt?.length ?? 0, user_email: userEmail });
    requestsTotal.inc({ model: currentModel, status: String(result.status) });
    return { error: result.data?.error?.message || 'Gemini API error', code: result.status, request_id: reqId, httpStatus: result.status };
  }

  if (!deadlineExceeded && providerAttempts > 0 && typedInputRejections === providerAttempts) {
    logGenerationRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: Date.now() - wallStart,
      status: 'error', retries, prompt_length: prompt?.length ?? 0, user_email: userEmail });
    requestsTotal.inc({ model: currentModel ?? 'unknown', status: '400' });
    return { error: 'The model provider rejected the request', code: 'REQUEST_REJECTED_UPSTREAM',
      request_id: reqId, httpStatus: 400 };
  }
  logGenerationRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: deadlineExceeded ? 'deadline_exceeded' : 'exhausted', retries, prompt_length: prompt?.length ?? 0, user_email: userEmail });
  requestsTotal.inc({ model: currentModel ?? 'unknown', status: deadlineExceeded ? 'deadline_exceeded' : 'exhausted' });
  if (deadlineExceeded) {
    return { error: 'Request deadline exceeded', lastError, code: 'DEADLINE_EXCEEDED', request_id: reqId, httpStatus: 503 };
  }
  return { error: 'All retries exhausted', lastError, code: 'RETRIES_EXHAUSTED', request_id: reqId, httpStatus: 503 };
}

function hasUsableEmbeddings(data, input) {
  const isVector = values => Array.isArray(values) && values.length > 0 &&
    Array.from(values).every(Number.isFinite);
  if (!Array.isArray(input)) return isVector(data?.embedding?.values);

  const items = data?.embeddings;
  if (!input.length || !Array.isArray(items) || items.length !== input.length || !isVector(items[0]?.values)) return false;
  const dimensions = items[0].values.length;
  return Array.from(items).every(item => isVector(item?.values) && item.values.length === dimensions);
}

/**
 * Core embedding logic with retry and key rotation.
 */
function usableEmbedding(data, input) {
  const valid = vector => Array.isArray(vector) && vector.length > 0 && Array.from(vector).every(Number.isFinite);
  if (!Array.isArray(input)) return valid(data?.embedding?.values);
  const items = data?.embeddings;
  if (!Array.isArray(items) || items.length !== input.length || !valid(items[0]?.values)) return false;
  const dimensions = items[0].values.length;
  return Array.from(items).every(item => valid(item?.values) && item.values.length === dimensions);
}

export async function runEmbed({ text, model, requestId, userEmail, signal } = {}) {
  const reqId = requestId ?? randomUUID();
  const currentModel = model ?? 'gemini-embedding-2-preview';
  const startedAt = Date.now();
  const deadline = startedAt + config.maxRetryWallMs;
  const finishCancelled = (masked, retries) => {
    logEmbeddingRequest({ request_id: reqId, model: currentModel, api_key_masked: masked, latency_ms: Date.now() - startedAt,
      status: 'cancelled', retries, user_email: userEmail });
    return { error: 'The request was cancelled', code: 'REQUEST_CANCELLED', request_id: reqId, httpStatus: 499 };
  };

  let lastError = null;
  let retries = 0;
  let lastKeyMasked = null;
  let model429Count = 0;
  let deadlineExceeded = false;
  const logTerminalError = (latencyMs = Date.now() - startedAt) => logEmbeddingRequest({
    request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: latencyMs,
    status: 'error', retries, user_email: userEmail,
  });

  for (let attempt = 0; attempt < config.maxRetries; attempt++) {
    if (signal?.aborted) return finishCancelled(lastKeyMasked, retries);
    if (attempt > 0) retries++;

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      deadlineExceeded = true;
      break;
    }

    // Circuit breaker: fast-fail if pool is completely exhausted
    const exhausted = attempt > 0 && await isPoolExhausted();
    if (signal?.aborted) return finishCancelled(lastKeyMasked, retries);
    if (exhausted) {
      logEmbeddingRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, user_email: userEmail });
      notifyAdminNoKeys();
      return { error: 'Key pool exhausted - all keys in cooldown', code: 'POOL_EXHAUSTED', request_id: reqId, httpStatus: 503 };
    }

    const { key, cause } = await getKeyBefore(deadline, signal);
    if (cause === 'cancelled' || signal?.aborted) {
      if (key) await returnKey(key);
      return finishCancelled(key ? maskKey(key) : lastKeyMasked, retries);
    }
    const providerBudget = deadline - Date.now();
    if (cause === 'deadline' || providerBudget <= 0) {
      if (key) await returnKey(key);
      deadlineExceeded = true;
      break;
    }
    const effectiveTimeoutMs = Math.min(config.requestTimeoutMs, providerBudget);
    if (!key) {
      logEmbeddingRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, user_email: userEmail });
      notifyAdminNoKeys();
      return { error: 'No API keys available', code: 'NO_KEYS', request_id: reqId, httpStatus: 503 };
    }
    lastKeyMasked = maskKey(key);

    let result;
    try {
      const embed = Array.isArray(text) ? batchEmbedContents : embedContent;
      result = signal ? await embed(key, currentModel, text, effectiveTimeoutMs, { signal })
        : await embed(key, currentModel, text, effectiveTimeoutMs);
    } catch (err) {
      if (signal?.aborted) {
        await returnKey(key);
        return finishCancelled(lastKeyMasked, retries);
      }
      if (isCredentialError(err)) {
        if (await settleCredentialError(key, err) === 'skip') continue;
        logError({ type: 'credential', model: currentModel, key_masked: lastKeyMasked, message: err.code });
        logTerminalError();
        return { error: CREDENTIALS_UNAVAILABLE_MESSAGE, code: CREDENTIALS_UNAVAILABLE_CODE, request_id: reqId, httpStatus: 503 };
      }
      await returnKey(key);
      if (err.code === 'TIMEOUT') {
        await recordFailure(currentModel, 'timeout');
        logError({ type: 'timeout', model: currentModel, key_masked: lastKeyMasked, message: err.message });
        modelTimeoutsTotal.inc({ model: currentModel });
        recordFailureRateTick().catch(() => {});
        lastError = 'timeout';
        continue;
      }
      await recordFailure(currentModel, 'other');
      logError({ type: 'other', model: currentModel, key_masked: lastKeyMasked, message: err.message });
      recordFailureRateTick().catch(() => {});
      logTerminalError();
      return { error: err.message, code: 'UPSTREAM_ERROR', request_id: reqId, httpStatus: 502 };
    }

    if (signal?.aborted) {
      await returnKey(key);
      return finishCancelled(lastKeyMasked, retries);
    }
    if (result.parseError) {
      await returnKey(key);
      await recordFailure(currentModel, 'other');
      logError({ type: 'parse_error', model: currentModel, key_masked: lastKeyMasked, message: 'Non-JSON upstream response' });
      recordFailureRateTick().catch(() => {});
      lastError = 'parse_error';
      continue; // Retry with another key
    }

    if (result.status === 200) {
      await returnKey(key);
      if (!usableEmbedding(result.data, text)) {
        const usage = publicGenerateUsage(result.data);
        logEmbeddingRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: result.latencyMs,
          status: 'empty', retries, user_email: userEmail, ...(usage && { usage_metadata: usage }) });
        requestsTotal.inc({ model: currentModel, status: 'empty' });
        return { error: 'Provider returned no usable embeddings', code: 'EMPTY_RESPONSE', request_id: reqId, httpStatus: 502 };
      }
      await recordSuccess(currentModel, result.latencyMs);
      logEmbeddingRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: result.latencyMs, status: 'success', retries, user_email: userEmail });
      requestsTotal.inc({ model: currentModel, status: 'success' });
      return {
        ...(result.data || {}),
        model: currentModel,
        request_id: reqId,
        retries,
        latency_ms: result.latencyMs,
      };
    }

    if (result.status === 429) {
      model429Count++;
      if (model429Count < 3) {
        await cooldownKey(key, COOLDOWN_429, '429_rate_limit');
        logError({ type: '429', model: currentModel, key_masked: lastKeyMasked });
        keyCooldownsTotal.inc();
        recordFailureRateTick().catch(() => {});
        lastError = '429';
        continue;
      }
      await cooldownKey(key, COOLDOWN_429, '429_exhausted');
      logError({ type: '429_EXHAUSTED', model: currentModel, key_masked: lastKeyMasked });
      break; // No fallback chain for embeddings yet
    }

    const keyFailure = classifyKeyFailure(result);
    if (keyFailure) {
      await disableKey(key, keyFailure);
      logError({ type: keyFailure, model: currentModel, key_masked: lastKeyMasked });
      recordFailureRateTick().catch(() => {});
      lastError = keyFailure;
      continue;
    }

    if ([500, 502, 503, 504, 400, 404].includes(result.status)) {
      await returnKey(key);
      await recordFailure(currentModel, result.status >= 500 ? '503' : 'other');
      logError({ type: String(result.status), model: currentModel, key_masked: lastKeyMasked });
      if (result.status === 503) model503Total.inc({ model: currentModel });
      recordFailureRateTick().catch(() => {});
      lastError = String(result.status);
      continue;
    }

    await returnKey(key);
    logError({ type: String(result.status), model: currentModel, key_masked: lastKeyMasked, message: result.data?.error?.message });
    logTerminalError(result.latencyMs);
    return { error: result.data?.error?.message || 'Gemini API error', code: result.status, request_id: reqId, httpStatus: result.status };
  }

  logEmbeddingRequest({ request_id: reqId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: deadlineExceeded ? 'deadline_exceeded' : 'exhausted', retries, user_email: userEmail });
  if (deadlineExceeded) {
    return { error: 'Request deadline exceeded', lastError, code: 'DEADLINE_EXCEEDED', request_id: reqId, httpStatus: 503 };
  }
  return { error: 'All retries exhausted', lastError, code: 'RETRIES_EXHAUSTED', request_id: reqId, httpStatus: 503 };
}

/**
 * Image generation with full key rotation, model fallback, and retry.
 * Uses dedicated image models that support responseModalities: ["IMAGE", "TEXT"].
 */
export async function runImageGeneration({ prompt, options = {}, requestId, userEmail } = {}) {
  const reqId = requestId ?? randomUUID();
  const wallStart = Date.now();
  const deadline = Date.now() + config.maxRetryWallMs;

  const imageModels = await getImageModels();
  if (!imageModels || imageModels.length === 0) {
    return { error: 'No image generation models configured', code: 'NO_IMAGE_MODELS', request_id: reqId, httpStatus: 503 };
  }
  let currentModel = imageModels[0];
  let modelIndex = 0;

  let lastKeyMasked = null;
  let retries = 0;
  let lastError = null;
  let model429Count = 0;
  let deadlineExceeded = false;

  for (let attempt = 0; attempt < config.maxRetries; attempt++) {
    if (attempt > 0) retries++;

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      deadlineExceeded = true;
      break;
    }
    const effectiveTimeoutMs = Math.min(config.requestTimeoutMs, Math.max(1000, remaining));

    const key = await getKey();
    if (!key) {
      notifyAdminNoKeys();
      return { error: 'No API keys available', code: 'NO_KEYS', request_id: reqId, httpStatus: 503 };
    }
    lastKeyMasked = maskKey(key);

    let result;
    try {
      result = await generateImage(key, currentModel, prompt, options, effectiveTimeoutMs);
    } catch (err) {
      if (isCredentialError(err)) {
        if (await settleCredentialError(key, err) === 'skip') continue;
        logError({ type: 'credential', model: currentModel, key_masked: lastKeyMasked, message: err.code, user_email: userEmail });
        return { error: CREDENTIALS_UNAVAILABLE_MESSAGE, code: CREDENTIALS_UNAVAILABLE_CODE, request_id: reqId, httpStatus: 503 };
      }
      await returnKey(key);
      if (err.code === 'TIMEOUT') {
        await recordFailure(currentModel, 'timeout');
        logError({ type: 'timeout', model: currentModel, key_masked: lastKeyMasked, message: err.message, user_email: userEmail });
        lastError = 'timeout';
        // Advance to next image model
        modelIndex++;
        currentModel = imageModels[modelIndex] ?? null;
        model429Count = 0;
        if (!currentModel) break;
        continue;
      }
      return { error: err.message, code: 'UPSTREAM_ERROR', request_id: reqId, httpStatus: 502 };
    }

    if (result.parseError) {
      await returnKey(key);
      await recordFailure(currentModel, 'other');
      logError({ type: 'parse_error', model: currentModel, key_masked: lastKeyMasked, message: 'Non-JSON upstream response' });
      lastError = 'parse_error';
      modelIndex++;
      currentModel = imageModels[modelIndex] ?? null;
      if (!currentModel) break;
      model429Count = 0;
      continue;
    }

    if (result.status === 200) {
      await returnKey(key);
      await recordSuccess(currentModel, result.latencyMs);
      recordKeySuccess(lastKeyMasked).catch(() => {});

      // Extract images from Gemini generateContent response
      const parts = result.data?.candidates?.[0]?.content?.parts ?? [];
      const images = [];
      let textResponse = '';
      for (const part of parts) {
        if (part.inlineData?.data) {
          images.push(part.inlineData.data);
        }
        if (part.text) {
          textResponse += part.text;
        }
      }

      return { images, text: textResponse, model: currentModel, request_id: reqId, latency_ms: result.latencyMs };
    }

    if (result.status === 429) {
      model429Count++;
      recordKeyFailure(lastKeyMasked).catch(() => {});
      await cooldownKey(key, COOLDOWN_429, '429_rate_limit');
      if (model429Count < 3) {
        lastError = '429';
        continue; // same model, rotate key
      }
      // 3 strikes — fall through to model switch
      logError({ type: '429_EXHAUSTED', model: currentModel, key_masked: lastKeyMasked });
    }

    const keyFailure = classifyKeyFailure(result);
    if (keyFailure) {
      recordKeyFailure(lastKeyMasked).catch(() => {});
      await disableKey(key, keyFailure);
      lastError = keyFailure;
      continue;
    }

    if ([500, 502, 503, 504, 400, 404].includes(result.status) || (result.status === 429 && model429Count >= 3)) {
      if (result.status !== 429) await returnKey(key);
      recordKeyFailure(lastKeyMasked).catch(() => {});
      await recordFailure(currentModel, result.status >= 500 ? '503' : 'other');
      logError({ type: String(result.status), model: currentModel, key_masked: lastKeyMasked });
      lastError = String(result.status);

      modelIndex++;
      currentModel = imageModels[modelIndex] ?? null;
      if (!currentModel) break;
      model429Count = 0;
      continue;
    }

    await returnKey(key);
    recordKeyFailure(lastKeyMasked).catch(() => {});
    const errMsg = result.data?.error?.message || 'Image generation failed';
    return { error: errMsg, code: String(result.status), request_id: reqId, httpStatus: result.status };
  }

  if (deadlineExceeded) {
    return { error: 'Request deadline exceeded', lastError, code: 'DEADLINE_EXCEEDED', request_id: reqId, httpStatus: 503 };
  }
  return { error: 'All retries exhausted', lastError, code: 'RETRIES_EXHAUSTED', request_id: reqId, httpStatus: 503 };
}

// ── Hivemind internal helpers (fire-and-forget, non-critical) ────────────────

/**
 * Embed text for hivemind using the configured embedding model.
 * Uses internal key rotation via runEmbed.
 * @returns {Promise<number[]|null>} - Embedding vector or null on failure
 */
async function _embedForHivemind(text) {
  observeRetrievalEfficiency(config.gatewayDecisionShadowEnabled, 'embedding_requested');
  const result = await runEmbed({ text, model: config.hivemindEmbeddingModel });
  if (result.error) {
    try { hivemindEmbeddingsTotal.inc({ operation: 'retrieve', status: 'failure' }); } catch { /* metrics outage */ }
    return null;
  }
  try { hivemindEmbeddingsTotal.inc({ operation: 'retrieve', status: 'success' }); } catch { /* metrics outage */ }
  return result.embedding?.values ?? null;
}

/**
 * Embed a snippet and store it in hivemind Redis (fire-and-forget).
 */
async function _embedAndStore(userEmail, snippet) {
  try {
    const result = await runEmbed({ text: snippet, model: config.hivemindEmbeddingModel });
    if (result.error) {
      try { hivemindEmbeddingsTotal.inc({ operation: 'store', status: 'failure' }); } catch { /* metrics outage */ }
      return;
    }
    const stored = await storeContext(userEmail, snippet, result.embedding?.values);
    try { hivemindEmbeddingsTotal.inc({ operation: 'store', status: stored ? 'success' : 'failure' }); }
    catch { /* metrics outage */ }
  } catch (err) {
    try { hivemindEmbeddingsTotal.inc({ operation: 'store', status: 'failure' }); } catch { /* metrics outage */ }
    console.warn('[Hivemind] embedAndStore error:', err.message);
  }
}
