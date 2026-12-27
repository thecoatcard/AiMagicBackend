import { getActiveCredentialMaterial } from '../db/credentials.js';
import { generateContent } from '../services/gemini.js';
import { buildProviderOptions, emptyTextRecovery } from './geminiRequestOptions.js';
import { isObservedProviderTimeout } from './largeDocumentShadow.js';
import { classifyProviderError, isConnectPhaseError, rateLimitScope } from './providerErrors.js';

const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_OBSERVED_TOKEN_COUNT = 2_147_483_647;
const RETRYABLE_PROVIDER_STATUS = new Set([400, 401, 403, 404, 429, 500, 502, 503, 504]);
const KNOWN_REFUSALS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL', 'TOO_MANY_TOOL_CALLS', 'MISSING_THOUGHT_SIGNATURE']);
const KNOWN_BLOCK_REASONS = new Set(['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'IMAGE_SAFETY', 'JAILBREAK']);
const USAGE_NAMES = {
  promptTokenCount: 'inputTokens',
  candidatesTokenCount: 'outputTokens',
  totalTokenCount: 'totalTokens',
  cachedContentTokenCount: 'cachedInputTokens',
  thoughtsTokenCount: 'reasoningTokens',
};

function observedUsage(metadata) {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const counters = {};
  for (const [providerName, ledgerName] of Object.entries(USAGE_NAMES)) {
    if (!Object.hasOwn(metadata, providerName)) continue;
    const count = metadata[providerName];
    if (Number.isInteger(count) && count >= 0 && count <= MAX_OBSERVED_TOKEN_COUNT) {
      counters[ledgerName] = count;
    }
  }
  return Object.keys(counters).length > 0 ? { source: 'observed', ...counters } : null;
}

function firstCandidateText(data) {
  const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : null;
  const parts = candidate?.content?.parts;
  if (!['STOP', 'MAX_TOKENS'].includes(candidate?.finishReason) || !Array.isArray(parts)) return null;

  const output = [];
  for (const part of parts) {
    if (part?.thought === true) continue;
    if (!part || typeof part.text !== 'string' || (part.thought !== undefined && part.thought !== false)) return null;
    output.push(part.text);
  }
  const text = output.join('');
  return text.trim().length > 0 ? text : null;
}

function knownNoOutput(data) {
  if (KNOWN_BLOCK_REASONS.has(data?.promptFeedback?.blockReason)) return true;
  const candidate = data?.candidates?.[0];
  if (KNOWN_REFUSALS.has(candidate?.finishReason)) return true;
  if (!['STOP', 'MAX_TOKENS'].includes(candidate?.finishReason)) return false;
  const parts = candidate?.content?.parts;
  // Only positively identified empty text is known. An unexpected shape stays unresolved.
  return parts == null || (Array.isArray(parts) && parts.every(part => part?.thought === true ||
    (part?.thought == null || part.thought === false) && typeof part?.text === 'string' && !part.text.trim()));
}

/** Creates a dispatch callback from server-approved model and output limits. */
export function createGeminiTextDispatch({
  providerModel, text, maxOutputTokens, maxResponseBytes, maxProviderMs, request, useCachedCredential = false, log = console,
}) {
  if (typeof providerModel !== 'string' || !MODEL_ID.test(providerModel)) {
    throw new TypeError('providerModel must be a Gemini model identifier');
  }
  if (typeof text !== 'string' || text.trim().length === 0) throw new TypeError('text is required');
  if (maxOutputTokens !== null && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1)) {
    throw new TypeError('maxOutputTokens must be a positive safe integer');
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > MAX_RESPONSE_BYTES) {
    throw new TypeError('maxResponseBytes must be between 1 byte and 2 MiB');
  }
  if (maxProviderMs !== undefined && (!Number.isSafeInteger(maxProviderMs) || maxProviderMs < 1 || maxProviderMs > 600_000)) {
    throw new TypeError('maxProviderMs must be between 1 and 600000 milliseconds');
  }

  // Built once, so an unknown tool name fails at preparation, never mid-dispatch.
  const providerOptions = buildProviderOptions({ maxOutputTokens, request });

  return async context => {
    // Failures before the provider request is sent are safe to retry on another key.
    let validContext = false;
    let providerRequestSent = false;
    try {
      const { credentialId, credentialLease, signal } = context;
      if (typeof credentialId !== 'string' || !UUID.test(credentialId) || !(signal instanceof AbortSignal)) {
        throw new Error('Invalid dispatch context');
      }
      validContext = true;
      context.beginProviderPreparation?.();
      signal.throwIfAborted();
      // The fast path passes a cached key, so no database read happens here.
      const key = useCachedCredential || context.credentialKey !== undefined
        ? context.credentialKey ?? null
        : credentialLease
          ? await getActiveCredentialMaterial(credentialId, { lease: credentialLease })
          : await getActiveCredentialMaterial(credentialId);
      signal.throwIfAborted();
      if (key === null) {
        log.warn('[gateway] generate failed: credential_not_active', { requestId: context.requestId, model: providerModel });
        return { status: 'FAILED', usage: null, retryable: true };
      }
      if (typeof key !== 'string' || key.length === 0) throw new Error('Credential unavailable');

      context.markProviderDispatched?.();
      providerRequestSent = true;
      const result = await generateContent(key, providerModel, text, providerOptions, undefined, {
        signal,
        maxResponseBytes,
        ...(maxProviderMs !== undefined && { providerDeadlineMs: maxProviderMs }),
        ...(useCachedCredential && { keyIsMaterial: true }),
      });
      signal.throwIfAborted();
      const { status, data, parseError } = result;
      if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error('Missing HTTP result');
      const usage = parseError ? null : observedUsage(data?.usageMetadata);
      if (status < 200 || status >= 300) {
        // Status and model only. The provider body is never logged.
        log.warn(`[gateway] generate failed: provider_status:${status}`, { requestId: context.requestId, model: providerModel });
        return {
          status: 'FAILED', usage, retryable: RETRYABLE_PROVIDER_STATUS.has(status), providerStatus: status,
          providerErrorClass: classifyProviderError(status, parseError ? null : data),
          ...(status === 429 && { providerRateScope: rateLimitScope(parseError ? null : data) }),
        };
      }

      if (!parseError && knownNoOutput(data)) {
        const stopped = data?.candidates?.[0]?.finishReason === 'STOP' && !data?.promptFeedback?.blockReason;
        return { status: 'FAILED', usage, ...(stopped && emptyTextRecovery(request)) };
      }
      if (status === 204 || (!parseError && data?.error != null)) return { status: 'FAILED', usage };
      const value = parseError ? null : firstCandidateText(data);
      if (value === null || value.includes(key)) throw new Error('Invalid Gemini text response');
      return { status: 'SUCCEEDED', value, usage,
        ...(data?.candidates?.[0]?.finishReason === 'MAX_TOKENS' && { finishReason: 'MAX_TOKENS' }) };
    } catch (error) {
      try { if (providerRequestSent && isObservedProviderTimeout(error, context.signal)) context.observeDocumentTimeout?.(); }
      catch { /* Advisory instrumentation only. */ }
      // Never sent, or failed while connecting: no provider work happened, so a retry is safe.
      if ((validContext && !providerRequestSent) || isConnectPhaseError(error)) {
        log.warn('[gateway] generate failed: before_provider_response', { requestId: context?.requestId, model: providerModel });
        return { status: 'FAILED', usage: null, retryable: true };
      }
      // Provider bodies, credential material, storage errors, and abort
      // reasons must never cross the adapter boundary.
      throw new Error('Gemini text dispatch did not confirm an outcome');
    }
  };
}
