import { randomUUID } from 'node:crypto';
import { getActiveCredentialMaterial } from '../db/credentials.js';
import { streamGenerateContent } from '../services/gemini.js';
import { buildProviderOptions } from './geminiRequestOptions.js';
import { TOOL_LIMITS } from './requestContract.js';
import { classifyProviderError, isConnectPhaseError, rateLimitScope, readErrorBody } from './providerErrors.js';

const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_OBSERVED_TOKEN_COUNT = 2_147_483_647;
const OWN_STOPS = new Set(['STREAM_LIMIT', 'STREAM_DRAIN_TIMEOUT']);
// Fixed reasons this adapter raises itself. Anything else is logged by error name only, never by message.
const KNOWN_REASONS = new Set([
  'Unexpected stream part', 'Invalid Gemini stream', 'Unexpected finish', 'Stream ended without a finish reason',
  'Missing HTTP result', 'Credential unavailable', 'Client disconnected',
]);
const reasonOf = error => (KNOWN_REASONS.has(error?.message) ? error.message : `${error?.name ?? 'Error'}${error?.code ? `:${error.code}` : ''}`);
const RETRYABLE_PROVIDER_STATUS = new Set([400, 401, 403, 404, 429, 500, 502, 503, 504]);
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
    const count = metadata[providerName];
    if (Number.isInteger(count) && count >= 0 && count <= MAX_OBSERVED_TOKEN_COUNT) counters[ledgerName] = count;
  }
  return Object.keys(counters).length > 0 ? { source: 'observed', ...counters } : null;
}

function positive(value, name, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new TypeError(`${name} must be a positive safe integer up to ${max}`);
  }
}

/**
 * Creates a streaming dispatch factory from server-approved model and bounds.
 * The route supplies a sink per request; the returned dispatch has the same
 * shape as the non-streaming adapters, so executeGatewayRequest is unchanged.
 * Only first-candidate visible text and bounded usage counters leave the adapter.
 */
export function createGeminiStreamDispatch({
  providerModel, text, maxOutputTokens, maxUpstreamBytes, maxLineBytes, request, useCachedCredential = false, log = console,
}) {
  if (typeof providerModel !== 'string' || !MODEL_ID.test(providerModel)) {
    throw new TypeError('providerModel must be a Gemini model identifier');
  }
  if (typeof text !== 'string' || text.trim().length === 0) throw new TypeError('text is required');
  if (maxOutputTokens !== null) positive(maxOutputTokens, 'maxOutputTokens', MAX_OBSERVED_TOKEN_COUNT);
  positive(maxUpstreamBytes, 'maxUpstreamBytes', 64 * 1024 * 1024);
  positive(maxLineBytes, 'maxLineBytes', 4 * 1024 * 1024);

  // Built once, so an unknown tool name fails at preparation, never mid-stream.
  const providerOptions = buildProviderOptions({ maxOutputTokens, request });
  // Function calls are only accepted for names the request declared. Without declarations, none are.
  const declaredFunctions = new Set((request?.functionDeclarations ?? []).map(declaration => declaration.name));

  return sink => async context => {
    let body;
    let stopUpstream;
    // Failures before the provider request is sent are safe to retry on another key.
    let validContext = false;
    let providerRequestSent = false;
    let finishReason = null;
    try {
      const { credentialId, credentialLease, signal } = context;
      if (typeof credentialId !== 'string' || !UUID.test(credentialId) || !(signal instanceof AbortSignal)) {
        throw new Error('Invalid dispatch context');
      }
      validContext = true;
      signal.throwIfAborted();
      // The fast path passes a cached key, so no database read happens here.
      const key = useCachedCredential || context.credentialKey !== undefined
        ? context.credentialKey ?? null
        : credentialLease
          ? await getActiveCredentialMaterial(credentialId, { lease: credentialLease })
          : await getActiveCredentialMaterial(credentialId);
      signal.throwIfAborted();
      if (key === null) {
        log.warn('[gateway] stream failed: credential_not_active', { requestId: context.requestId, model: providerModel });
        return { status: 'FAILED', usage: null, retryable: true };
      }
      if (typeof key !== 'string' || key.length === 0) throw new Error('Credential unavailable');

      providerRequestSent = true;
      const result = await streamGenerateContent(key, providerModel, text, providerOptions, undefined, {
        signal,
        ...(useCachedCredential && { keyIsMaterial: true }),
      });
      body = result.bodyStream;
      // Do not rely on the transport alone: an abort always ends the body.
      body.on('error', () => {});
      stopUpstream = () => body.destroy();
      signal.addEventListener('abort', stopUpstream, { once: true });
      signal.throwIfAborted();
      if (!Number.isInteger(result.status) || result.status < 100 || result.status > 599) {
        throw new Error('Missing HTTP result');
      }
      // A provider error body is never forwarded or logged. A small bounded read
      // only picks a label from a short enum, then the body is dropped.
      if (result.status !== 200) {
        // Status and model only. The body may echo request content.
        log.warn(`[gateway] stream failed: provider_status:${result.status}`, {
          requestId: context.requestId, model: providerModel,
        });
        const errorBody = await readErrorBody(body);
        const providerErrorClass = classifyProviderError(result.status, errorBody);
        return {
          status: 'FAILED', usage: null, retryable: RETRYABLE_PROVIDER_STATUS.has(result.status),
          providerStatus: result.status, providerErrorClass,
          ...(result.status === 429 && { providerRateScope: rateLimitScope(errorBody) }),
        };
      }

      // Headers are sent only now, so earlier failures stay plain JSON.
      await sink.start(context.requestId, providerModel);

      const decoder = new TextDecoder('utf-8', { fatal: true });
      let usage = null;
      let finished = false;
      let refused = false;
      let pending = '';
      let received = 0;

      // Never logged: the arguments are user data. An undeclared name or an oversize call fails the stream.
      async function emitToolCall(part) {
        const { name, args, id } = part.functionCall;
        if (typeof name !== 'string' || !declaredFunctions.has(name)) throw new Error('Unexpected stream part');
        const callArgs = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
        if (Buffer.byteLength(JSON.stringify(callArgs), 'utf8') > TOOL_LIMITS.maxArgsBytes) throw new Error('Unexpected stream part');
        const signature = part.thoughtSignature;
        await sink.toolCall({
          id: typeof id === 'string' && id.length > 0 && id.length <= TOOL_LIMITS.maxIdLength ? id : `call_${randomUUID()}`,
          name,
          args: callArgs,
          ...(typeof signature === 'string' && signature.length > 0 && signature.length <= TOOL_LIMITS.maxSignatureLength &&
            { thoughtSignature: signature }),
        });
      }

      async function handleLine(line) {
        if (!line.startsWith('data:')) return;
        const chunk = JSON.parse(line.slice(5));
        usage = observedUsage(chunk?.usageMetadata) ?? usage;
        const candidate = Array.isArray(chunk?.candidates) ? chunk.candidates[0] : null;
        for (const part of candidate?.content?.parts ?? []) {
          if (part?.thought === true) continue;
          if (part?.functionCall !== undefined && declaredFunctions.size > 0) {
            await emitToolCall(part);
            continue;
          }
          if (typeof part?.text !== 'string') throw new Error('Unexpected stream part');
          if (part.text.length === 0) continue;
          if (part.text.includes(key)) throw new Error('Invalid Gemini stream');
          await sink.delta(part.text);
        }
        if (candidate?.finishReason) {
          finishReason = candidate.finishReason;
          // SAFETY, RECITATION and the like are an answer from the provider, not a lost outcome.
          if (!['STOP', 'MAX_TOKENS'].includes(candidate.finishReason)) refused = true;
          finished = true;
        }
      }

      try {
        for await (const piece of body) {
          received += piece.byteLength;
          if (received > maxUpstreamBytes) throw Object.assign(new Error('Upstream limit'), { code: 'STREAM_LIMIT' });
          pending += decoder.decode(piece, { stream: true });
          let newline = pending.indexOf('\n');
          while (newline !== -1) {
            await handleLine(pending.slice(0, newline).replace(/\r$/, ''));
            pending = pending.slice(newline + 1);
            newline = pending.indexOf('\n');
          }
          if (pending.length > maxLineBytes) throw Object.assign(new Error('Line limit'), { code: 'STREAM_LIMIT' });
        }
        pending += decoder.decode();
        if (pending.length > 0) await handleLine(pending.replace(/\r$/, ''));
      } catch (error) {
        // Our own bounds stop the upstream request and are a known failure.
        if (OWN_STOPS.has(error?.code)) {
          log.warn(`[gateway] stream failed: ${error.code.toLowerCase()}`, { requestId: context.requestId, model: providerModel });
          return { status: 'FAILED', usage };
        }
        throw error;
      }
      // A known refusal is a known failure. Output may already be sent, so it is not retried.
      if (refused) {
        log.warn('[gateway] stream failed: finish_reason', { requestId: context.requestId, model: providerModel, finishReason });
        return { status: 'FAILED', usage };
      }
      // An early end without a finish reason is ambiguous, never a success.
      if (!finished) throw new Error('Stream ended without a finish reason');
      return { status: 'SUCCEEDED', value: null, usage };
    } catch (error) {
      // Never sent, or failed while connecting (no response yet): a retry is safe.
      if ((validContext && !providerRequestSent) || (!body && isConnectPhaseError(error))) {
        log.warn('[gateway] stream failed: before_provider_response', { requestId: context?.requestId, model: providerModel });
        return { status: 'FAILED', usage: null, retryable: true };
      }
      // Provider bodies, credential material, storage errors, and abort
      // reasons must never cross the adapter boundary.
      // The reason is a fixed label or an error name, and the finish reason is a provider enum. No content.
      log.warn('[gateway] stream unresolved', { requestId: context?.requestId, model: providerModel, reason: reasonOf(error), finishReason });
      throw new Error('Gemini stream dispatch did not confirm an outcome');
    } finally {
      // Stops the upstream request on every exit path, including disconnects.
      if (stopUpstream) context.signal.removeEventListener('abort', stopUpstream);
      body?.destroy();
    }
  };
}
