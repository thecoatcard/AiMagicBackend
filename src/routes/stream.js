import { randomUUID } from 'crypto';
import { config } from '../config.js';
import { getKey, returnKey, cooldownKey, disableKey, recordKeySuccess, recordKeyFailure, isPoolExhausted, classifyKeyFailure } from '../redis/keyPool.js';
import { isCredentialError, settleCredentialError, CREDENTIALS_UNAVAILABLE_CODE, CREDENTIALS_UNAVAILABLE_MESSAGE } from '../credentials/credentialFailure.js';
import { recordSuccess, recordFailure, getBestModel } from '../redis/modelHealth.js';
import { getActiveFallbackModels, getImageModels } from '../redis/modelConfig.js';
import { hasNativeSignedHistory, legacyGenerationFamily, legacyModelCandidates } from '../gateway/textModelSelection.js';
import { streamGenerateContent } from '../services/gemini.js';
import { logRequest, logError } from '../db/logger.js';
import { LEGACY_REQUEST_OPERATIONS } from '../db/legacyRequestOperations.js';
import { requestedLegacyModality } from '../db/legacyRequestModality.js';
import { COATCARD_DESKTOP_CLIENT } from '../auth/session.js';
import { checkUserRateLimit, refundQuota } from '../middleware/rateLimiter.js';
import { checkGenerationEnabled } from '../middleware/systemChecks.js';
import { notifyAdminNoKeys } from '../services/notifications.js';
import { imagesSchema, historySchema, filesSchema, validateGenerationInput } from './generate.js';
import { parseFilesToContent } from '../services/fileParsers.js';
import { maskKey } from '../services/orchestrator.js';
import { recordFailureRateTick, isHivemindRuntimeEnabled } from '../redis/systemConfig.js';
import { isHivemindEnabled, retrieveContext, storeContext, buildContextPrefix } from '../services/hivemind.js';
import { withHivemindBudget } from '../services/hivemindBudget.js';
import { runEmbed } from '../services/orchestrator.js';
import { config as appConfig } from '../config.js';
import { observeRetrievalEfficiency } from '../gateway/retrievalEfficiencyShadow.js';
import { getRedis } from '../redis/client.js';
import { waitForStreamDrain, watchStreamDisconnect } from './streamCancellation.js';
import { createLegacySseUsageObserver, projectHiddenTerminalMetadata } from './legacySseUsage.js';
import {
  requestsTotal,
  requestDuration,
  retriesTotal,
  keyCooldownsTotal,
  model503Total,
  modelTimeoutsTotal,
  hivemindEmbeddingsTotal,
} from '../metrics/index.js';



// A provider TCP chunk can end inside a UTF-8 character or a JSON field.
// Only the Gemma filter needs complete lines. Other streams stay byte-for-byte.
async function* completeSseLines(body, onData) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  for await (const chunk of body) {
    onData();
    pending += decoder.decode(typeof chunk === 'string' ? Buffer.from(chunk) : chunk, { stream: true });
    const end = pending.lastIndexOf('\n');
    if (end >= 0) {
      yield pending.slice(0, end + 1);
      pending = pending.slice(end + 1);
    }
    if (pending.length > 1024 * 1024) throw new Error('Provider stream line too long');
  }
  pending += decoder.decode();
  if (pending) yield pending;
}

const streamReceipt = Symbol('streamReceipt');
const STREAM_STATUS_HEADER = 'x-aimagic-stream-status';
const STREAM_STATUS_VERSION = 'v1';

function terminalStreamFrame(payload) {
  return '\n\nevent: aimagic.terminal\ndata: ' + JSON.stringify(payload) + '\n\n';
}

export async function streamRoutes(fastify) {
  fastify.post('/v1/generate/stream', {
    onRequest: async (request, reply) => {
      request[streamReceipt] = randomUUID();
      reply.header('X-Request-Id', request[streamReceipt]);
      reply.header('X-Generation-Admission', 'not-admitted');
    },
    bodyLimit: 20 * 1024 * 1024, // base64 images and files
    preHandler: [checkGenerationEnabled, validateGenerationInput, checkUserRateLimit],
    schema: {
      body: {
        type: 'object',
        properties: {
          prompt: { type: 'string', minLength: 1 },
          images: imagesSchema,
          files: filesSchema,
          model: { type: 'string' },
          temperature: { type: 'number', minimum: 0, maximum: 2 },
          maxOutputTokens: { type: 'integer', minimum: 1 },
          systemInstruction: { type: 'string', minLength: 1, maxLength: 32768 },
          history: historySchema,
          thinkingBudget: { type: 'integer', minimum: 0, maximum: 24576 },
          responseModalities: { type: 'array', items: { type: 'string' } },
          speechConfig:       { type: 'object' },
          parts:              { type: 'array', items: { type: 'object' } },
          tools:              { type: 'array', items: { type: 'object' } },
          toolConfig:         { type: 'object' },
        },
      },
    },
  }, async (request, reply) => {
    const { prompt, images, files, model, temperature, maxOutputTokens,
      systemInstruction, history, thinkingBudget, responseModalities, speechConfig, parts, tools, toolConfig } = request.body;
 
    // Parse files (PDF → inline binary part, Excel/CSV → extracted text)
    let parsedFiles;
    if (files?.length) {
      try {
        parsedFiles = await parseFilesToContent(files);
      } catch (err) {
        await refundQuota(request.user.email, 1, request.legacyQuotaWindow).catch(() => {});
        const status = [413, 503].includes(err.statusCode) ? err.statusCode : 400;
        return reply.code(status).send({ error: err.message, code: err.code || 'BAD_REQUEST' });
      }
    }
 
    const options = {};
    if (temperature !== undefined) options.temperature = temperature;
    if (maxOutputTokens !== undefined) options.maxOutputTokens = maxOutputTokens;
    if (images?.length) options.images = images;
    if (parsedFiles?.length) options.files = parsedFiles;
    if (systemInstruction) options.systemInstruction = systemInstruction;
    if (history?.length) options.history = history;
    if (thinkingBudget !== undefined) options.thinkingBudget = thinkingBudget;
    if (responseModalities !== undefined) options.responseModalities = responseModalities;
    if (speechConfig !== undefined) options.speechConfig = speechConfig;
    if (parts?.length) options.parts = parts;
    if (tools?.length) options.tools = tools;
    if (toolConfig) options.toolConfig = toolConfig;

    const requestId = request[streamReceipt];
    const negotiatedStatus = request.headers?.[STREAM_STATUS_HEADER] === STREAM_STATUS_VERSION;
    const user = request.user;
    const userEmail = user?.email;
    // A signed-in session's server-verified client slot is lineage, not binary attestation.
    // Never infer a client from caller metadata, an older record, or the account alone.
    const attributed = user?.sessionClient === COATCARD_DESKTOP_CLIENT && Boolean(user.sessionId)
      && typeof userEmail === 'string' && Boolean(userEmail.trim()) && user.sessionVersion !== 'v2'
      && !user.supportSession && !user.impersonated;
    // The route has already validated the requested model against server configuration.
    // Log only a compact model ID, never arbitrary caller text or provider details.
    const safeModelId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) ? value : null;
    const modelRouting = {
      requested_mode: model == null ? 'automatic' : 'explicit',
      requested_model: safeModelId(model),
      first_dispatched_model: null,
      last_dispatched_model: null,
      dispatches: 0,
    };
    const modality = requestedLegacyModality(responseModalities);
    const logStreamRequest = entry => logRequest({
      ...entry, operation: LEGACY_REQUEST_OPERATIONS.GENERATION,
      ...(modality && { requested_modality: modality }),
      ...(attributed && { client_product: 'coatcard', user_email: userEmail.trim().toLowerCase() }),
      model_routing: { ...modelRouting },
    });
    // Explicit multimodal parts replace the fallback prompt. Count text only, never opaque media or tool fields.
    const promptLength = Array.isArray(parts) && parts.length
      ? parts.reduce((sum, part) => sum + (typeof part?.text === 'string' ? part.text.length : 0), 0)
      : prompt?.length ?? 0;
    const wallStart = Date.now();
    const res = reply.raw;
    let retries = 0;
    let lastKeyMasked = null;
    let idleTimer;
    let activeBodyStream;
    function destroyUpstream(error) {
      activeBodyStream?.destroy(error);
      activeBodyStream = null;
    }
    const signal = watchStreamDisconnect(res, error => {
      clearTimeout(idleTimer);
      destroyUpstream(error);
    });
    function finishCancelled(currentModel) {
      destroyUpstream();
      reply.hijack();
      logStreamRequest({
        request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked,
        latency_ms: Date.now() - wallStart, status: 'cancelled', retries,
        prompt_length: promptLength, user_email: userEmail,
      });
    }

    // ── Hivemind: retrieve relevant prior context for this user ────────────
    let hivemindRuntimeOn = false;
    if (userEmail && prompt && isHivemindEnabled() && !signal.aborted) {
      let embeddingPending = false;
      const metric = status => {
        try { hivemindEmbeddingsTotal.inc({ operation: 'retrieve', status }); } catch { /* metrics outage */ }
      };
      const lookup = await withHivemindBudget(signal, async contextSignal => {
        const enabled = await isHivemindRuntimeEnabled();
        contextSignal.throwIfAborted();
        if (!enabled) return { enabled: false };
        observeRetrievalEfficiency(appConfig.gatewayDecisionShadowEnabled, 'embedding_requested');
        embeddingPending = true;
        const embedResult = await runEmbed({ text: prompt, model: appConfig.hivemindEmbeddingModel, signal: contextSignal });
        contextSignal.throwIfAborted();
        embeddingPending = false;
        metric(embedResult && !embedResult.error ? 'success' : 'failure');
        const queryVector = embedResult?.embedding?.values;
        const snippets = queryVector ? await retrieveContext(userEmail, queryVector, { signal: contextSignal }) : [];
        contextSignal.throwIfAborted();
        return { enabled: true, prefix: buildContextPrefix(snippets) };
      });
      if (embeddingPending && ['timeout', 'unavailable'].includes(lookup.status)) {
        metric(lookup.status === 'timeout' ? 'timeout' : 'failure');
      }
      hivemindRuntimeOn = lookup.value?.enabled === true;
      const prefix = lookup.value?.prefix;
      if (prefix) {
        options.systemInstruction = options.systemInstruction
          ? prefix + '\n\n---\n\n' + options.systemInstruction : prefix;
      }
    }

    if (signal.aborted) return finishCancelled(model);
    // ── Model selection — mirrors orchestrator.js logic ──────────────────────
    const family = legacyGenerationFamily(responseModalities);
    const fallbackModels = hasNativeSignedHistory(history) ? [model] : legacyModelCandidates(
      family === 'image' ? await getImageModels() : await getActiveFallbackModels(), family, options);
    if (signal.aborted) return finishCancelled(model);

    const triedModels = new Set();
    async function nextFallback(configuredOrder = false) {
      const remaining = fallbackModels.filter(candidate => !triedModels.has(candidate));
      if (!remaining.length || configuredOrder) return remaining[0] ?? null;
      const ranked = await getBestModel(remaining);
      return remaining.includes(ranked) ? ranked : null;
    }

    let currentModel = model ?? await nextFallback();
    if (signal.aborted) return finishCancelled(currentModel);

    // Short-circuit: if admin removed all fallback models AND caller omitted
    // `model`, send a clean 503 instead of looping with a null model.
    if (!currentModel) {
      if (userEmail) refundQuota(userEmail, 1, request.legacyQuotaWindow).catch(() => {});
      reply.status(503);
      return { error: 'No models available', code: 'NO_MODELS', request_id: requestId };
    }

    // Wall-clock request deadline — caps total retry time regardless of how
    // many attempts remain.
    const deadline = Date.now() + config.maxRetryWallMs;
    let deadlineExceeded = false;

    let model429Count = 0; // Consecutive 429 tracking for currentModel
    // ─────────────────────────────────────────────────────────────────────────

    for (let attempt = 0; attempt < config.maxRetries; attempt++) {
      if (signal.aborted) return finishCancelled(currentModel);
      if (attempt > 0) retries++;

      // Wall-clock deadline guard
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        deadlineExceeded = true;
        break;
      }
      const effectiveTimeoutMs = Math.min(config.requestTimeoutMs, Math.max(1000, remaining));

      // Tear down the previous attempt before starting a fallback.
      destroyUpstream();

      const key = await getKey();
      if (signal.aborted) {
        if (key) await returnKey(key);
        return finishCancelled(currentModel);
      }
      if (!key) {
        logStreamRequest({ request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: promptLength, user_email: userEmail });
        requestsTotal.inc({ model: currentModel ?? 'unknown', status: 'no_keys' });
        notifyAdminNoKeys();
        if (userEmail) refundQuota(userEmail, 1, request.legacyQuotaWindow).catch(() => {});
        reply.status(503);
        return { error: 'No API keys available', code: 'NO_KEYS', request_id: requestId };
      }
      lastKeyMasked = maskKey(key);

      let result;
      try {
        reply.header('X-Generation-Admission', 'admitted');
        // Count attempts that reach the provider adapter, not fallback selections or confirmed responses.
        if (modelRouting.dispatches === 0) modelRouting.first_dispatched_model = safeModelId(currentModel);
        modelRouting.last_dispatched_model = safeModelId(currentModel);
        modelRouting.dispatches++;
        triedModels.add(currentModel);
        result = await streamGenerateContent(key, currentModel, prompt ?? '', options, effectiveTimeoutMs, { signal });
        // Track for guaranteed teardown next iteration / on success.
        activeBodyStream = result.bodyStream ?? null;
        // Prevent "Unhandled 'error' event" crash if the stream is destroyed or aborted
        result.bodyStream?.on('error', (err) => {
          if (!signal.aborted) fastify.log.warn({ err }, '[stream] bodyStream error');
        });
      } catch (err) {
        if (isCredentialError(err)) {
          const outcome = await settleCredentialError(key, err);
          if (signal.aborted) return finishCancelled(currentModel);
          if (outcome === 'skip') continue;
          logError({ type: 'credential', model: currentModel, key_masked: lastKeyMasked, message: err.code });
          logStreamRequest({ request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: promptLength, user_email: userEmail });
          requestsTotal.inc({ model: currentModel, status: 'error' });
          if (userEmail) refundQuota(userEmail, 1, request.legacyQuotaWindow).catch(() => {});
          reply.status(503);
          return { error: CREDENTIALS_UNAVAILABLE_MESSAGE, code: CREDENTIALS_UNAVAILABLE_CODE, request_id: requestId };
        }
        await returnKey(key);
        if (signal.aborted) return finishCancelled(currentModel);

        if (err.code === 'TIMEOUT') {
          await recordFailure(currentModel, 'timeout');
          logError({ type: 'timeout', model: currentModel, key_masked: lastKeyMasked, message: err.message, user_email: userEmail });
          modelTimeoutsTotal.inc({ model: currentModel });
          recordFailureRateTick().catch(() => {});

          const next = await nextFallback(true);
          if (!next) break;
          currentModel = next;
          model429Count = 0; // Reset counter for new model
          continue;
        }

        logError({ type: 'other', model: currentModel, key_masked: lastKeyMasked, message: err.message });
        logStreamRequest({ request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: promptLength, user_email: userEmail });
        requestsTotal.inc({ model: currentModel, status: 'error' });
        if (userEmail) refundQuota(userEmail, 1, request.legacyQuotaWindow).catch(() => {});
        reply.status(502);
        return { error: err.message, code: 'UPSTREAM_ERROR', request_id: requestId };
      }

      if (signal.aborted) {
        await returnKey(key);
        return finishCancelled(currentModel);
      }

      if (result.status === 429) {
        model429Count++;
        recordKeyFailure(lastKeyMasked).catch(() => {});
        if (model429Count < 3) {
          logError({ type: '429', model: currentModel, key_masked: lastKeyMasked, message: `Rate limit hit ${model429Count}/3` });
          keyCooldownsTotal.inc();
          recordFailureRateTick().catch(() => {});
          await cooldownKey(key, config.cooldownMs * 2, '429_rate_limit');
          continue; // same model, rotate key (loop-top will tear down activeBodyStream)
        }
        logError({ type: '429_EXHAUSTED', model: currentModel, key_masked: lastKeyMasked, message: 'Rate limit hit 3 times, switching model' });
        await cooldownKey(key, config.cooldownMs * 2, '429_exhausted'); // Still cooldown the key that triggered it
      }

      let errorData;
      if ([400, 401, 403].includes(result.status)) {
        try { errorData = await result.bodyStream?.json(); } catch { errorData = null; }
        if (signal.aborted) {
          await returnKey(key);
          return finishCancelled(currentModel);
        }
      }
      const keyFailure = classifyKeyFailure({ status: result.status, data: errorData });
      if (keyFailure) {
        await disableKey(key, keyFailure);
        recordKeyFailure(lastKeyMasked).catch(() => {});
        logError({ type: keyFailure, model: currentModel, key_masked: lastKeyMasked, message: `Status ${result.status}: credential rejected` });
        recordFailureRateTick().catch(() => {});
        continue;
      }

      // Handle 5xx and explicit 4xx switches (400, 404)
      if ([500, 502, 503, 504, 400, 404].includes(result.status) || (result.status === 429 && model429Count >= 3)) {
        if (result.status !== 429) {
          // For non-429 paths the key was not yet returned and the failure
          // not yet recorded — do so here. (429 path already handled both above,
          // so we MUST NOT repeat them or we'd double-cooldown / double-count.)
          await returnKey(key);
          recordKeyFailure(lastKeyMasked).catch(() => {});
        }

        const type = String(result.status);
        await recordFailure(currentModel, result.status >= 500 ? '503' : 'other');
        logError({ type, model: currentModel, key_masked: lastKeyMasked });
        if (result.status === 503) model503Total.inc({ model: currentModel });
        recordFailureRateTick().catch(() => {});

        const next = await nextFallback();
        if (!next) break;
        currentModel = next;
        model429Count = 0; // Reset counter for new model
        continue;
      }

      if (result.status !== 200) {
        destroyUpstream();
        await returnKey(key);
        await recordFailure(currentModel, 'other');
        logError({ type: String(result.status), model: currentModel, key_masked: lastKeyMasked, message: `Streaming error status: ${result.status}` });
        logStreamRequest({ request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: promptLength, user_email: userEmail });
        requestsTotal.inc({ model: currentModel, status: String(result.status) });
        if (userEmail) refundQuota(userEmail, 1, request.legacyQuotaWindow).catch(() => {});
        reply.status(result.status >= 400 && result.status < 600 ? result.status : 502);
        return { error: 'Gemini API error', code: String(result.status), request_id: requestId };
      }

      // ── Success — stream back to client ────────────────────────────────────
      await returnKey(key);
      if (signal.aborted) return finishCancelled(currentModel);

      reply.hijack();

      // Disable Nagle's algorithm — prevents OS from batching small SSE chunks
      // into larger TCP packets, causing multi-second delivery delays.
      res.socket?.setNoDelay?.(true);

      // Keep the same normalized origin, Vary and exposed headers as JSON and gateway SSE.
      const headers = {
        ...reply.getHeaders(),
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Model-Used': currentModel,
        ...(negotiatedStatus && { [STREAM_STATUS_HEADER]: STREAM_STATUS_VERSION }),
      };
      res.writeHead(200, headers);

      // Flush headers to client immediately — headers are lazy in Node.js HTTP.
      res.write(': ok\n\n');

      let streamStatus = 'error';
      let streamedText = '';  // Accumulate for hivemind storage
      let inThoughtBlock = false;
      const isGemma4 = currentModel.startsWith('gemma-4');
      const usage = createLegacySseUsageObserver();
      const delivered = isGemma4 ? createLegacySseUsageObserver() : usage;

      // Stream idle timeout: if no data arrives for streamIdleTimeoutMs, destroy the stream.
      // This catches the case where Gemini returns 200 headers but never sends body data.
      function resetIdleTimer() {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          destroyUpstream(Object.assign(new Error('stream_idle_timeout'), { code: 'STREAM_IDLE_TIMEOUT' }));
        }, config.streamIdleTimeoutMs);
      }
      resetIdleTimer();

      try {
        const body = isGemma4 ? completeSseLines(result.bodyStream, resetIdleTimer) : result.bodyStream;
        for await (const chunk of body) {
          signal.throwIfAborted();
          resetIdleTimer();

          if (res.writableEnded) break;
          if (!chunk || chunk.length === 0) continue;

          usage.push(chunk);
          let outputChunk = chunk;

          // Strip Gemma 4 / DeepSeek thinking blocks natively on the backend stream
          if (isGemma4) {
            const strChunk = chunk.toString();
            const lines = strChunk.split('\n');
            let modified = false;
            let newLines = [];
            
            for (const line of lines) {
              if (line.startsWith('data:') && line.slice(5).trim() && line.slice(5).trim() !== '[DONE]') {
                try {
                  const dataObj = JSON.parse(line.slice(5));
                  let parts = dataObj?.candidates?.[0]?.content?.parts;
                  
                  if (parts && parts.length > 0) {
                    const originalLength = parts.length;
                    
                    // 1. Natively strip any parts marked as thought
                    parts = parts.filter(p => !p.thought);
                    
                    if (parts.length === 0) {
                      // Keep safe accounting and finish evidence, never the hidden parts.
                      const metadata = projectHiddenTerminalMetadata(dataObj);
                      if (metadata) newLines.push('data: ' + JSON.stringify(metadata));
                      modified = true;
                      continue;
                    }

                    // 2. Fallback text-based regex stripping for Gemma 4 text streams
                    let txtModified = false;
                    if (typeof parts[0].text === 'string') {
                      const txt = parts[0].text;
                      let newTxt = txt;
                      let startIdx = -1;
                      
                      if (!inThoughtBlock) {
                        startIdx = Math.max(
                          txt.indexOf('<|channel>thought'),
                          txt.indexOf('<think>'),
                          txt.indexOf('<thought>')
                        );
                        if (startIdx !== -1) inThoughtBlock = true;
                      }

                      if (inThoughtBlock) {
                        let endIdx = -1;
                        let tagLen = 0;
                        
                        const e1 = txt.indexOf('<channel|>');
                        if (e1 !== -1) { endIdx = e1; tagLen = 10; }
                        const e2 = txt.indexOf('</think>');
                        if (e2 !== -1 && (endIdx === -1 || e2 < endIdx)) { endIdx = e2; tagLen = 8; }
                        const e3 = txt.indexOf('</thought>');
                        if (e3 !== -1 && (endIdx === -1 || e3 < endIdx)) { endIdx = e3; tagLen = '</thought>'.length; }

                        if (endIdx !== -1) {
                          inThoughtBlock = false;
                          if (startIdx !== -1) {
                            newTxt = txt.slice(0, startIdx) + txt.slice(endIdx + tagLen);
                          } else {
                            newTxt = txt.slice(endIdx + tagLen);
                          }
                        } else {
                          if (startIdx !== -1) {
                            newTxt = txt.slice(0, startIdx);
                          } else {
                            newTxt = '';
                          }
                        }
                      }

                      if (newTxt !== txt) {
                        parts[0].text = newTxt;
                        txtModified = true;
                      }
                    }

                    // Re-serialize the chunk if we stripped any parts or text
                    if (txtModified || parts.length !== originalLength) {
                      dataObj.candidates[0].content.parts = parts;
                      newLines.push('data: ' + JSON.stringify(dataObj));
                      modified = true;
                      continue;
                    }
                  }
                } catch {
                  throw new Error('Invalid provider stream data');
                }
              }
              newLines.push(line);
            }

            if (modified) {
              outputChunk = Buffer.from(newLines.join('\n'));
            }
          }

          // Capture text for hivemind (lightweight — only first 300 chars)
          if (hivemindRuntimeOn && streamedText.length < 300) {
            const str = outputChunk.toString();
            // Extract text from SSE data lines: data: {"candidates":[{"content":{"parts":[{"text":"..."}]}}]}
            const matches = str.matchAll(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/g);
            for (const m of matches) {
              if (streamedText.length < 300) {
                try { streamedText += JSON.parse(`"${m[1]}"`); } catch { /* skip */ }
              }
            }
          }

          // write() returns false when kernel send-buffer is full (backpressure).
          const ok = res.write(outputChunk);
          if (isGemma4) delivered.push(outputChunk);
          if (!ok) {
            clearTimeout(idleTimer);
            await waitForStreamDrain(res, signal, config.streamIdleTimeoutMs);
            resetIdleTimer();
          }
        }
        signal.throwIfAborted();
        usage.finish();
        delivered.finish();
        if (!usage.succeeded || !delivered.succeeded) {
          throw Object.assign(new Error('Provider stream ended before confirmed completion'), { code: 'STREAM_INCOMPLETE' });
        }
        streamStatus = 'success';
        if (negotiatedStatus && !res.destroyed && !res.writableEnded) {
          res.write(terminalStreamFrame({ status: 'succeeded', request_id: requestId }));
        }
      } catch (streamErr) {
        clearTimeout(idleTimer);
        streamStatus = signal.aborted ? 'cancelled' : 'error';
        if (!signal.aborted && streamErr.code !== 'STREAM_DRAIN_TIMEOUT') recordFailureRateTick().catch(() => {});
        if (streamErr.code === 'STREAM_DRAIN_TIMEOUT') {
          // A blocked client cannot receive an SSE error frame. Close both ends.
          destroyUpstream();
          res.destroy();
        } else if (!signal.aborted && !res.destroyed && !res.writableEnded) {
          const isIdleTimeout = streamErr.code === 'STREAM_IDLE_TIMEOUT';
          const errMsg = isIdleTimeout ? 'Stream stalled: no data received from provider' : 'Stream interrupted before completion';
          const errCode = isIdleTimeout ? 'STREAM_IDLE_TIMEOUT' : 'STREAM_ERROR';
          // Isolate our terminal frame even when the last provider chunk was incomplete.
          if (negotiatedStatus) {
            const code = streamErr.code === 'STREAM_INCOMPLETE' ? 'STREAM_INCOMPLETE' : errCode;
            res.write(terminalStreamFrame({ status: 'failed', error: errMsg, code, request_id: requestId }));
          } else {
            res.write(`\n\ndata: ${JSON.stringify({ error: errMsg, code: errCode, request_id: requestId })}\n\n`);
          }
        }
      } finally {
        clearTimeout(idleTimer);
        destroyUpstream();
        if (!res.destroyed && !res.writableEnded) res.end();
        // On interruption, only count completely framed provider data.
        usage.finish({ clean: false });
        const duration = Date.now() - wallStart;
        requestsTotal.inc({ model: currentModel, status: streamStatus });
        requestDuration.observe({ model: currentModel }, duration);
        if (retries > 0) retriesTotal.inc({ model: currentModel }, retries);
        if (streamStatus === 'success') {
          void Promise.resolve().then(() => recordSuccess(currentModel, duration)).catch(() => {});
          void Promise.resolve().then(() => recordKeySuccess(lastKeyMasked)).catch(() => {});
        }

        // ── Hivemind: store prompt+response for future context (fire-and-forget)
        if (hivemindRuntimeOn && isHivemindEnabled() && userEmail && prompt && streamedText && streamStatus === 'success') {
          const snippet = prompt.slice(0, 200) + '\n---\n' + streamedText.slice(0, 300);
          (async () => {
            // Idempotency guard: BullMQ retries / client retries may resubmit
            // the same logical request. SET-NX on requestId prevents duplicate
            // hivemind entries with different UUIDs but identical content.
            try {
              const guardKey = `hm:store_guard:${requestId}`;
              const acquired = await getRedis().set(guardKey, '1', 'EX', 600, 'NX');
              if (acquired !== 'OK') return; // already stored for this requestId
            } catch { /* Redis unreachable — degrade gracefully and proceed */ }
            try {
              const r = await runEmbed({ text: snippet, model: appConfig.hivemindEmbeddingModel });
              if (r?.error) {
                try { hivemindEmbeddingsTotal.inc({ operation: 'store', status: 'failure' }); } catch { /* metrics outage */ }
                return;
              }
              const stored = await storeContext(userEmail, snippet, r?.embedding?.values);
              try { hivemindEmbeddingsTotal.inc({ operation: 'store', status: stored ? 'success' : 'failure' }); }
              catch { /* metrics outage */ }
            } catch {
              try { hivemindEmbeddingsTotal.inc({ operation: 'store', status: 'failure' }); } catch { /* metrics outage */ }
            }
          })();
        }

        // Log to MongoDB so /v1/usage and /v1/logs include stream requests —
        // without this, stream requests are invisible to analytics even though
        // They count against quota; the prehandler persisted their usage receipt.
        logStreamRequest({
          request_id: requestId,
          model: currentModel,
          api_key_masked: lastKeyMasked,
          latency_ms: duration,
          latency_measured: duration >= 0,
          status: streamStatus,
          ...(usage.latest && { usage_metadata: usage.latest }),
          retries,
          prompt_length: promptLength,
          user_email: userEmail,
          ...(usage.latest && { usage_metadata: usage.latest }),
        });
      }
      return;
    }

    // All retries exhausted
    // Final teardown: any stream from the last attempt that broke out of the
    // loop (e.g. via `if (!currentModel) break;`) must not be left dangling.
    if (signal.aborted) return finishCancelled(currentModel);
    destroyUpstream();
    const exitStatus = deadlineExceeded ? 'deadline_exceeded' : 'exhausted';
    logStreamRequest({ request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: exitStatus, retries, prompt_length: promptLength, user_email: userEmail });
    requestsTotal.inc({ model: currentModel ?? 'unknown', status: exitStatus });
    if (userEmail) refundQuota(userEmail, 1, request.legacyQuotaWindow).catch(() => {});
    reply.status(503);
    if (deadlineExceeded) {
      return { error: 'Request deadline exceeded', code: 'DEADLINE_EXCEEDED', request_id: requestId };
    }
    return { error: 'All retries exhausted', code: 'RETRIES_EXHAUSTED', request_id: requestId };
  });
}
