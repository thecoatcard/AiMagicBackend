import { getActiveCredentialMaterial } from '../db/credentials.js';
import { batchEmbedContents, embedContent } from '../services/gemini.js';
import { classifyProviderError, isConnectPhaseError, rateLimitScope } from './providerErrors.js';

const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_TEXTS = 32;
const MAX_TOTAL_TEXT_BYTES = 64 * 1024;
const MAX_DIMENSIONS = 3072;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_OBSERVED_TOKEN_COUNT = 2_147_483_647;
const RETRY_STATUSES = new Set([401, 403, 429, 500, 502, 503, 504]);

function observedUsage(metadata) {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const usage = {};
  for (const [field, name] of [['promptTokenCount', 'inputTokens'], ['totalTokenCount', 'totalTokens']]) {
    if (!Object.hasOwn(metadata, field)) continue;
    const count = metadata[field];
    if (Number.isInteger(count) && count >= 0 && count <= MAX_OBSERVED_TOKEN_COUNT) usage[name] = count;
  }
  return Object.keys(usage).length > 0 ? { source: 'observed', ...usage } : null;
}

function readVectors(data, count, dimensions) {
  const embeddings = count === 1 ? [data?.embedding] : data?.embeddings;
  if (!Array.isArray(embeddings) || embeddings.length !== count) throw new Error('Invalid embedding count');

  const vectors = [];
  for (const embedding of embeddings) {
    const values = embedding?.values;
    if (!Array.isArray(values) || values.length !== dimensions) throw new Error('Invalid embedding dimensions');
    const vector = [...values];
    if (!vector.every(Number.isFinite)) throw new Error('Invalid embedding value');
    vectors.push(vector);
  }
  return vectors;
}

/** Creates one provider dispatch from server-approved embedding settings. */
export function createGeminiEmbedDispatch({
  providerModel, texts, dimensions, maxResponseBytes, useCachedCredential = false, log = console,
}) {
  if (typeof providerModel !== 'string' || !MODEL_ID.test(providerModel)) {
    throw new TypeError('providerModel must be a Gemini model identifier');
  }
  if (!Array.isArray(texts) || texts.length < 1 || texts.length > MAX_TEXTS) {
    throw new TypeError('texts must contain between 1 and 32 entries');
  }
  const inputs = [...texts];
  let totalBytes = 0;
  for (const text of inputs) {
    if (typeof text !== 'string') throw new TypeError('texts must contain nonblank strings');
    totalBytes += Buffer.byteLength(text, 'utf8');
    if (totalBytes > MAX_TOTAL_TEXT_BYTES) throw new TypeError('texts must fit within 64 KiB');
    if (text.trim().length === 0) throw new TypeError('texts must contain nonblank strings');
  }
  if (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > MAX_DIMENSIONS) {
    throw new TypeError('dimensions must be between 1 and 3072');
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > MAX_RESPONSE_BYTES) {
    throw new TypeError('maxResponseBytes must be between 1 byte and 2 MiB');
  }

  return async context => {
    let validated = false;
    let sent = false;
    try {
      const { credentialId, credentialLease, signal } = context;
      if (typeof credentialId !== 'string' || !UUID.test(credentialId) || !(signal instanceof AbortSignal)) {
        throw new Error('Invalid dispatch context');
      }
      validated = true;
      context.beginProviderPreparation?.();
      signal.throwIfAborted();
      const key = useCachedCredential || context.credentialKey !== undefined
        ? context.credentialKey ?? null
        : credentialLease
          ? await getActiveCredentialMaterial(credentialId, { lease: credentialLease })
          : await getActiveCredentialMaterial(credentialId);
      signal.throwIfAborted();
      if (key === null) {
        log.warn('[gateway] embed failed: credential_not_active', { requestId: context.requestId, model: providerModel });
        return { status: 'FAILED', usage: null, retryable: true };
      }
      if (typeof key !== 'string' || key.length === 0) throw new Error('Credential unavailable');

      const transport = {
        signal, maxResponseBytes, outputDimensionality: dimensions,
        ...(useCachedCredential && { keyIsMaterial: true }),
      };
      context.markProviderDispatched?.();
      sent = true;
      const result = inputs.length === 1
        ? await embedContent(key, providerModel, inputs[0], undefined, transport)
        : await batchEmbedContents(key, providerModel, inputs, undefined, transport);
      signal.throwIfAborted();
      const { status, data, parseError } = result;
      if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error('Missing HTTP result');
      const usage = parseError ? null : observedUsage(data?.usageMetadata);
      if (status < 200 || status >= 300) {
        // Status and model only. The provider body is never logged.
        log.warn(`[gateway] embed failed: provider_status:${status}`, { requestId: context.requestId, model: providerModel });
        return { status: 'FAILED', usage, retryable: RETRY_STATUSES.has(status), providerStatus: status,
          providerErrorClass: classifyProviderError(status, parseError ? null : data),
          ...(status === 429 && { providerRateScope: rateLimitScope(parseError ? null : data) }) };
      }
      if (status === 204) return { status: 'FAILED', usage };
      if (parseError) throw new Error('Incomplete Gemini embedding response');

      try {
        return { status: 'SUCCEEDED', value: { embeddings: readVectors(data, inputs.length, dimensions) }, usage };
      } catch {
        // A complete, parsed reply with unusable vectors is a known failure, not an unknown transport outcome.
        return { status: 'FAILED', usage };
      }
    } catch (error) {
      if (!context?.signal?.aborted && ((validated && !sent) || isConnectPhaseError(error))) {
        return { status: 'FAILED', usage: null, retryable: true };
      }
      // Keep provider bodies, credentials and abort reasons inside the adapter.
      throw new Error('Gemini embedding dispatch did not confirm an outcome');
    }
  };
}
