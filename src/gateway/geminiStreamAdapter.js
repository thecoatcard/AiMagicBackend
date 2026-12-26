import { randomUUID } from 'node:crypto';
import { getActiveCredentialMaterial } from '../db/credentials.js';
import { streamGenerateContent } from '../services/gemini.js';
import { buildProviderOptions, emptyTextRecovery } from './geminiRequestOptions.js';
import { createStructuredStreamObserver } from './structuredOutputShadow.js';
import { isObservedProviderTimeout } from './largeDocumentShadow.js';
import { TOOL_LIMITS } from './requestContract.js';
import { classifyProviderError, isConnectPhaseError, rateLimitScope, readErrorBody } from './providerErrors.js';

const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_OBSERVED_TOKEN_COUNT = 2_147_483_647;
const TRAILING_USAGE_GRACE_MS = 250;
const OWN_STOPS = new Set(['STREAM_LIMIT', 'STREAM_DRAIN_TIMEOUT', 'PROVIDER_STREAM_ERROR']);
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
  providerModel, text, maxOutputTokens, maxUpstreamBytes, maxLineBytes, maxProviderMs, request, onStreamFailure, onSlowFirstOutput, useCachedCredential = false, log = console,
}) {
  if (typeof providerModel !== 'string' || !MODEL_ID.test(providerModel)) {
    throw new TypeError('providerModel must be a Gemini model identifier');
  }
  if (typeof text !== 'string' || text.trim().length === 0) throw new TypeError('text is required');
  if (maxOutputTokens !== null) positive(maxOutputTokens, 'maxOutputTokens', MAX_OBSERVED_TOKEN_COUNT);
  positive(maxUpstreamBytes, 'maxUpstreamBytes', 64 * 1024 * 1024);
  positive(maxLineBytes, 'maxLineBytes', 4 * 1024 * 1024);
  if (maxProviderMs !== undefined) positive(maxProviderMs, 'maxProviderMs', 600_000);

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
    let providerStarted = null;
    let outputTiming;
    let hasVisibleText = false;
    let finishReason = null;
    function observeSlowOutput() {
      if (providerStarted !== null && performance.now() - providerStarted >= 8_000) {
        try { onSlowFirstOutput?.(); } catch { /* Advisory only. */ }
      }
    }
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
        log.warn('[gateway] stream failed: credential_not_active', { requestId: context.requestId, model: providerModel });
        return { status: 'FAILED', usage: null, retryable: true };
      }
      if (typeof key !== 'string' || key.length === 0) throw new Error('Credential unavailable');

      context.markProviderDispatched?.();
      providerRequestSent = true;
      providerStarted = performance.now();
      const result = await streamGenerateContent(key, providerModel, text, providerOptions, undefined, {
        signal,
        ...(maxProviderMs !== undefined && { providerDeadlineMs: maxProviderMs }),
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
        // Only these statuses need body details for classification or quota scope.
        // The finally block destroys unread bodies, including stalled 5xx responses.
        const errorBody = [400, 403, 429].includes(result.status) ? await readErrorBody(body) : null;
        const providerErrorClass = classifyProviderError(result.status, errorBody);
        return {
          status: 'FAILED', usage: null, retryable: RETRYABLE_PROVIDER_STATUS.has(result.status),
          providerStatus: result.status, providerErrorClass,
          ...(result.status === 429 && { providerRateScope: rateLimitScope(errorBody) }),
        };
      }

      const headersMs = Math.round(performance.now() - providerStarted);
      function firstOutput(kind) {
        outputTiming = {
          requestId: context.requestId, model: providerModel, headersMs, kind,
          firstOutputMs: Math.round(performance.now() - providerStarted),
        };
      }

      // Commit the downstream stream only when there is deliverable output.
      // A confirmed empty attempt can otherwise never fall back.
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let usage = null;
      let finished = false;
      let terminalMarkerSeen = false;
      let refused = false;
      let trailingTimer;
      const trailingDeadline = new Error('Trailing provider usage deadline');
      // hasVisibleText survives the abort handler for precise stall attribution.
      let leadingWhitespace = '';
      const structured = request?.responseFormat === 'json' && typeof context.observeStructuredOutput === 'function'
        ? createStructuredStreamObserver({ objectOnly: context.shadowJsonObject === true }) : null;
      let pending = '';
      let skipLeadingLf = false;
      let dataLines = [];
      let eventBytes = 0;
      let received = 0;

      // Never logged: the arguments are user data. An undeclared name or an oversize call fails the stream.
      async function emitToolCall(part) {
        const { name, args, id } = part.functionCall;
        if (typeof name !== 'string' || !declaredFunctions.has(name)) throw new Error('Unexpected stream part');
        const callArgs = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
        if (Buffer.byteLength(JSON.stringify(callArgs), 'utf8') > TOOL_LIMITS.maxArgsBytes) throw new Error('Unexpected stream part');
        const signature = part.thoughtSignature;
        // A tool call is visible output. Start the stream lazily, like the first text delta, and never replay after it.
        if (!hasVisibleText) {
          observeSlowOutput();
          try { context.observeFirstText?.(performance.now() - providerStarted); } catch { /* Advisory instrumentation only. */ }
          await sink.start(context.requestId, providerModel);
          hasVisibleText = true;
          firstOutput('tool_call');
        }
        await sink.toolCall({
          id: typeof id === 'string' && id.length > 0 && id.length <= TOOL_LIMITS.maxIdLength ? id : `call_${randomUUID()}`,
          name,
          args: callArgs,
          ...(typeof signature === 'string' && signature.length > 0 && signature.length <= TOOL_LIMITS.maxSignatureLength &&
            { thoughtSignature: signature }),
        });
      }

      function assertLineLimit(line) {
        if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
          throw Object.assign(new Error('Line limit'), { code: 'STREAM_LIMIT' });
        }
      }

      function beginTrailingGrace() {
        // Never extend the grace period on later frames. Destruction unblocks a
        // held read; the exact local error is separate from a provider failure.
        const budget = Number.isFinite(context.deadlineAtMs)
          ? Math.max(0, context.deadlineAtMs - performance.now() - 20) : TRAILING_USAGE_GRACE_MS;
        trailingTimer ??= setTimeout(() => body.destroy(trailingDeadline), Math.min(TRAILING_USAGE_GRACE_MS, budget));
      }

      async function finishEvent() {
        if (!dataLines.length) return;
        const data = dataLines.join('\n').trim();
        dataLines = [];
        eventBytes = 0;
        if (!data) return;
        if (data === '[DONE]') {
          // A transport marker is not a semantic finish by itself. After
          // a confirmed finish or refusal, it makes the bounded drain unnecessary.
          terminalMarkerSeen = finished || refused;
          return;
        }
        const chunk = JSON.parse(data);
        const newUsage = observedUsage(chunk?.usageMetadata);
        if (newUsage) {
          usage = { ...usage, ...newUsage };
          context.observeUsage?.(usage);
        }
        if (chunk?.error != null) {
          const status = chunk.error.code;
          const providerStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
          throw Object.assign(new Error('Provider ended the stream with an error'), { code: 'PROVIDER_STREAM_ERROR', providerStatus });
        }
        const candidate = Array.isArray(chunk?.candidates) ? chunk.candidates[0] : null;
        const block = chunk?.promptFeedback?.blockReason;
        if (typeof block === 'string' && block && block !== 'BLOCK_REASON_UNSPECIFIED') {
          refused = true;
          beginTrailingGrace();
          return;
        }
        if (refused) return;
        const terminal = candidate?.finishReason;
        if (terminal && terminal !== 'FINISH_REASON_UNSPECIFIED' && terminal !== 'STOP' && terminal !== 'MAX_TOKENS') {
          // Classify the whole event before exposing any of its content.
          refused = true;
          finished = true;
          finishReason = 'PROVIDER_REFUSAL';
          beginTrailingGrace();
          return;
        }
        // After semantic completion, only usage/error metadata can matter.
        if (finished) return;
        for (const part of candidate?.content?.parts ?? []) {
          if (part?.thought === true) continue;
          if (part?.functionCall !== undefined && declaredFunctions.size > 0) {
            await emitToolCall(part);
            continue;
          }
          if (typeof part?.text !== 'string') throw new Error('Unexpected stream part');
          if (part.text.length === 0) continue;
          if (part.text.includes(key)) throw new Error('Invalid Gemini stream');
          structured?.append(part.text);
          if (!hasVisibleText) {
            if (!part.text.trim()) {
              leadingWhitespace += part.text;
              if (Buffer.byteLength(leadingWhitespace) > Math.min(maxLineBytes, 4096)) {
                throw Object.assign(new Error('Whitespace prefix limit'), { code: 'STREAM_LIMIT' });
              }
              continue;
            }
            observeSlowOutput();
          try { context.observeFirstText?.(performance.now() - providerStarted); } catch { /* Advisory instrumentation only. */ }
            await sink.start(context.requestId, providerModel);
            hasVisibleText = true;
            firstOutput('delta');
            if (leadingWhitespace) {
              await sink.delta(leadingWhitespace);
              leadingWhitespace = '';
            }
          }
          await sink.delta(part.text);
        }
        if (terminal === 'STOP' || terminal === 'MAX_TOKENS') {
          finishReason = terminal;
          finished = true;
          beginTrailingGrace();
        }
      }

      async function handleLine(line) {
        assertLineLimit(line);
        if (line === '') return finishEvent();
        if (line !== 'data' && !line.startsWith('data:')) return;
        const value = line.slice(5).replace(/^ /, '');
        eventBytes += Buffer.byteLength(value, 'utf8') + (dataLines.length ? 1 : 0);
        if (eventBytes > maxLineBytes || dataLines.length >= 4096) {
          throw Object.assign(new Error('Provider event limit'), { code: 'STREAM_LIMIT' });
        }
        dataLines.push(value);
      }

      async function consume(text) {
        if (!text) return;
        if (skipLeadingLf && text[0] === '\n') text = text.slice(1);
        skipLeadingLf = false;
        const combined = pending + text;
        const endings = /[\r\n]/g;
        let offset = 0;
        for (let match; (match = endings.exec(combined)) !== null;) {
          await handleLine(combined.slice(offset, match.index));
          if (match[0] === '\r') {
            if (combined[endings.lastIndex] === '\n') endings.lastIndex++;
            else if (endings.lastIndex === combined.length) skipLeadingLf = true;
          }
          offset = endings.lastIndex;
        }
        pending = combined.slice(offset);
        assertLineLimit(pending);
      }

      try {
        for await (const piece of body) {
          received += piece.byteLength;
          if (received > maxUpstreamBytes) throw Object.assign(new Error('Upstream limit'), { code: 'STREAM_LIMIT' });
          await consume(decoder.decode(piece, { stream: true }));
          // Process the entire received chunk (including any late error) first.
          // The explicit transport terminator avoids waiting on an open socket;
          // when absent we retain the existing trailing-usage grace period.
          if (terminalMarkerSeen && !pending.length && !dataLines.length) break;
        }
        await consume(decoder.decode());
        if (pending.length > 0) await handleLine(pending);
        await finishEvent(); // Preserve compatibility with a complete final JSON event at clean EOF.
      } catch (error) {
        if (error !== trailingDeadline || (!finished && !refused) || signal.aborted) {
          if (error?.code === 'PROVIDER_STREAM_ERROR' && onStreamFailure) {
            const { providerStatus } = error;
            // Never replay visible output or log provider messages that may contain prompt text.
            log.warn('[gateway] stream failed: provider_stream_error', {
              requestId: context.requestId, model: providerModel, providerStatus, hasVisibleText, received,
            });
            const transient = providerStatus === undefined || [500, 502, 503, 504].includes(providerStatus);
            if (transient) onStreamFailure(providerStatus);
            return { status: 'FAILED', usage, providerStatus,
              ...(hasVisibleText && [500, 502, 503, 504].includes(providerStatus) && { partialProviderFailure: true }),
              ...(transient && !hasVisibleText && !usage && { retryable: true, retryReason: 'stream_error' }) };
          }
          // Our own bounds stop the upstream request and are a known failure.
          if (OWN_STOPS.has(error?.code)) {
            log.warn(`[gateway] stream failed: ${error.code.toLowerCase()}`, { requestId: context.requestId, model: providerModel });
            return { status: 'FAILED', usage };
          }
          throw error;
        }
      } finally {
        clearTimeout(trailingTimer);
      }
      signal.throwIfAborted();
      // A known refusal is a known failure. Output may already be sent, so it is not retried.
      if (refused) {
        log.warn('[gateway] stream failed: finish_reason', { requestId: context.requestId, model: providerModel, finishReason });
        return { status: 'FAILED', usage };
      }
      // An early end without a finish reason is ambiguous, never a success.
      if (!finished) throw new Error('Stream ended without a finish reason');
      if (!hasVisibleText) return { status: 'FAILED', usage, ...(finishReason === 'STOP' && emptyTextRecovery(request)) };
      try { if (structured) context.observeStructuredOutput(structured.finish(finishReason)); }
      catch { /* Advisory validation never changes a stream result. */ }
      return { status: 'SUCCEEDED', value: null, usage,
        ...(finishReason === 'MAX_TOKENS' && { finishReason }) };
    } catch (error) {
      try { if (providerRequestSent && isObservedProviderTimeout(error, context.signal)) context.observeDocumentTimeout?.(); }
      catch { /* Advisory instrumentation only. */ }
      // Recognized upstream transport header/body timeout without deliverable
      // output is useful routing evidence for a future request, even though
      // this request's outcome remains unresolved. Do not mark client/local
      // deadline aborts, connection setup failures or ambiguous resets; and
      // never send a provider status (which would globally demote the model).
      const transportTimeoutCode = error?.code === 'TIMEOUT' ? error.originalCode : error?.code;
      if (providerRequestSent && !hasVisibleText && !context.signal?.aborted &&
          ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(transportTimeoutCode)) {
        try { onStreamFailure?.(undefined); } catch { /* advisory only */ }
      }

      // Never sent, or failed while connecting (no response yet): a retry is safe.
      if ((validContext && !providerRequestSent) || (!body && isConnectPhaseError(error))) {
        log.warn('[gateway] stream failed: before_provider_response', { requestId: context?.requestId, model: providerModel });
        return { status: 'FAILED', usage: null, retryable: true };
      }
      // Provider bodies, credential material, storage errors, and abort
      // reasons must never cross the adapter boundary.
      // The reason is a fixed label or an error name, and the finish reason is a provider enum. No content.
      const transportPhase = ['UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_CONNECT_TIMEOUT'].includes(transportTimeoutCode) ? transportTimeoutCode : undefined;
      log.warn('[gateway] stream unresolved', { requestId: context?.requestId, model: providerModel, reason: reasonOf(error), finishReason, hasVisibleText, ...(transportPhase && { transportPhase }) });
      throw new Error('Gemini stream dispatch did not confirm an outcome');
    } finally {
      // Stops the upstream request on every exit path, including disconnects.
      if (stopUpstream) context.signal.removeEventListener('abort', stopUpstream);
      body?.destroy();
      if (outputTiming) {
        try { log.info?.('[gateway] stream timing', outputTiming); } catch { /* best effort */ }
      }
    }
  };
}
