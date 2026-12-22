import { randomUUID } from 'crypto';
import { config } from '../config.js';
import { getKey, returnKey, cooldownKey, disableKey, recordKeySuccess, recordKeyFailure, isPoolExhausted, classifyKeyFailure } from '../redis/keyPool.js';
import { isCredentialError, settleCredentialError, CREDENTIALS_UNAVAILABLE_CODE, CREDENTIALS_UNAVAILABLE_MESSAGE } from '../credentials/credentialFailure.js';
import { recordSuccess, recordFailure, getBestModel } from '../redis/modelHealth.js';
import { getActiveFallbackModels, ALL_SUPPORTED_MODELS } from '../redis/modelConfig.js';
import { streamGenerateContent } from '../services/gemini.js';
import { logRequest, logError } from '../db/logger.js';
import { LEGACY_REQUEST_OPERATIONS } from '../db/legacyRequestOperations.js';
import { checkUserRateLimit, refundQuota } from '../middleware/rateLimiter.js';
import { notifyAdminNoKeys } from '../services/notifications.js';
import { imagesSchema, historySchema, filesSchema } from './generate.js';
import { parseFileToContent } from '../services/fileParsers.js';
import { maskKey } from '../services/orchestrator.js';
import { recordFailureRateTick, isHivemindRuntimeEnabled } from '../redis/systemConfig.js';
import { isHivemindEnabled, retrieveContext, storeContext, buildContextPrefix } from '../services/hivemind.js';
import { runEmbed } from '../services/orchestrator.js';
import { config as appConfig } from '../config.js';
import { getRedis } from '../redis/client.js';
import { waitForStreamDrain, watchStreamDisconnect } from './streamCancellation.js';
import { createLegacySseUsageObserver } from './legacySseUsage.js';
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

export async function streamRoutes(fastify) {
  fastify.post('/v1/generate/stream', {
    bodyLimit: 20 * 1024 * 1024, // base64 images and files
    preHandler: checkUserRateLimit,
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
          systemInstruction: { type: 'string', minLength: 1, maxLength: 8192 },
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
 
    if (!prompt && (!images || images.length === 0) && (!files || files.length === 0) && (!parts || parts.length === 0)) {
      reply.status(400);
      return { error: 'Either prompt, images, files, or parts must be provided', code: 'BAD_REQUEST' };
    }
 
    if (images) {
      for (const img of images) {
        const t = img.type ?? 'base64';
        if (t === 'base64' && !img.data) {
          reply.status(400);
          return { error: 'Images of type "base64" must include a "data" field', code: 'BAD_REQUEST' };
        }
        if (t === 'url' && !img.url?.startsWith('https://')) {
          reply.status(400);
          return { error: 'Image URLs must use HTTPS', code: 'BAD_REQUEST' };
        }
      }
    }
 
    // Parse files (PDF → inline binary part, Excel/CSV → extracted text)
    let parsedFiles;
    if (files?.length) {
      try {
        parsedFiles = files.map(f => parseFileToContent(f));
      } catch (err) {
        reply.status(400);
        return { error: err.message, code: 'BAD_REQUEST' };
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

    const requestId = randomUUID();
    const userEmail = request.user?.email;
    const promptLength = prompt?.length ?? 0;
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
      logGenerationRequest({
        request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked,
        latency_ms: Date.now() - wallStart, status: 'cancelled', retries,
        prompt_length: promptLength, user_email: userEmail,
      });
    }

    // ── Hivemind: retrieve relevant prior context for this user ────────────
    let hivemindRuntimeOn = true;
    try {
      hivemindRuntimeOn = await isHivemindRuntimeEnabled();
    } catch {
      // Redis unavailable — fall back to existing behaviour
      hivemindRuntimeOn = true;
    }
    if (!signal.aborted && hivemindRuntimeOn && isHivemindEnabled() && userEmail && prompt) {
      try {
        // Time-box the embedding call so a slow / retrying embed pipeline
        // never blocks SSE response start for more than 1.5s. If it doesn't
        // finish in time, skip hivemind retrieval and proceed to stream.
        const embedPromise = runEmbed({ text: prompt, model: appConfig.hivemindEmbeddingModel });
        let timedOut = false;
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => { timedOut = true; reject(new Error('embed_timeout')); }, 1500)
        );
        const embedResult = await Promise.race([embedPromise, timeoutPromise]).catch(() => null);
        if (timedOut) {
          try { hivemindEmbeddingsTotal.inc({ operation: 'retrieve', status: 'timeout' }); } catch { /* metrics outage */ }
        } else if (embedResult && !embedResult.error) {
          try { hivemindEmbeddingsTotal.inc({ operation: 'retrieve', status: 'success' }); } catch { /* metrics outage */ }
        } else {
          try { hivemindEmbeddingsTotal.inc({ operation: 'retrieve', status: 'failure' }); } catch { /* metrics outage */ }
        }
        const queryVector = embedResult?.embedding?.values;
        if (queryVector) {
          const snippets = await retrieveContext(userEmail, queryVector);
          const prefix = buildContextPrefix(snippets);
          if (prefix) {
            options.systemInstruction = options.systemInstruction
              ? `${prefix}\n\n---\n\n${options.systemInstruction}`
              : prefix;
          }
        }
      } catch (err) {
        // Non-critical — proceed without hivemind
        fastify.log.warn({ err }, '[Hivemind] stream retrieve failed');
      }
    }

    if (signal.aborted) return finishCancelled(model);
    // ── Model selection — mirrors orchestrator.js logic ──────────────────────
    const fallbackModels = await getActiveFallbackModels();
    if (signal.aborted) return finishCancelled(model);

    // Validate user-supplied model — accept hard-coded defaults AND admin-configured fallback models
    if (model && !ALL_SUPPORTED_MODELS.includes(model) && !fallbackModels.includes(model)) {
      if (userEmail) refundQuota(userEmail, 1).catch(() => {});
      reply.status(400);
      return { error: `Model '${model}' is not supported`, code: 'INVALID_MODEL', request_id: requestId };
    }
    let currentModel = model ?? await getBestModel(fallbackModels);
    if (signal.aborted) return finishCancelled(currentModel);

    // Short-circuit: if admin removed all fallback models AND caller omitted
    // `model`, send a clean 503 instead of looping with a null model.
    if (!currentModel) {
      if (userEmail) refundQuota(userEmail, 1).catch(() => {});
      reply.status(503);
      return { error: 'No models available', code: 'NO_MODELS', request_id: requestId };
    }

    let fallbackIndex = fallbackModels.indexOf(currentModel); // -1 = custom model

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
        logGenerationRequest({ request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: promptLength, user_email: userEmail });
        requestsTotal.inc({ model: currentModel ?? 'unknown', status: 'no_keys' });
        notifyAdminNoKeys();
        if (userEmail) refundQuota(userEmail, 1).catch(() => {});
        reply.status(503);
        return { error: 'No API keys available', code: 'NO_KEYS', request_id: requestId };
      }
      lastKeyMasked = maskKey(key);

      let result;
      try {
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
          logGenerationRequest({ request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: promptLength, user_email: userEmail });
          requestsTotal.inc({ model: currentModel, status: 'error' });
          if (userEmail) refundQuota(userEmail, 1).catch(() => {});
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

          // Fall back to next lighter model — same logic as orchestrator.js
          if (fallbackIndex === -1) {
            fallbackIndex = 0;
            currentModel = fallbackModels[0] ?? null;
          } else {
            fallbackIndex++;
            currentModel = fallbackModels[fallbackIndex] ?? null;
          }
          model429Count = 0; // Reset counter for new model
          if (!currentModel) break;
          continue;
        }

        logError({ type: 'other', model: currentModel, key_masked: lastKeyMasked, message: err.message });
        logGenerationRequest({ request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: promptLength, user_email: userEmail });
        requestsTotal.inc({ model: currentModel, status: 'error' });
        if (userEmail) refundQuota(userEmail, 1).catch(() => {});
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

        const remaining = fallbackIndex === -1
          ? fallbackModels
          : fallbackModels.slice(fallbackIndex + 1);
        if (remaining.length === 0) break;
        currentModel = await getBestModel(remaining);
        if (!currentModel) break;
        fallbackIndex = fallbackModels.indexOf(currentModel);
        model429Count = 0; // Reset counter for new model
        continue;
      }

      if (result.status !== 200) {
        destroyUpstream();
        await returnKey(key);
        await recordFailure(currentModel, 'other');
        logError({ type: String(result.status), model: currentModel, key_masked: lastKeyMasked, message: `Streaming error status: ${result.status}` });
        logGenerationRequest({ request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: 'error', retries, prompt_length: promptLength, user_email: userEmail });
        requestsTotal.inc({ model: currentModel, status: String(result.status) });
        if (userEmail) refundQuota(userEmail, 1).catch(() => {});
        reply.status(result.status >= 400 && result.status < 600 ? result.status : 502);
        return { error: 'Gemini API error', code: String(result.status), request_id: requestId };
      }

      // ── Success — stream back to client ────────────────────────────────────
      await returnKey(key);
      if (signal.aborted) return finishCancelled(currentModel);
      const headersLatencyMs = Date.now() - wallStart;
      requestDuration.observe({ model: currentModel }, headersLatencyMs);
      if (retries > 0) retriesTotal.inc({ model: currentModel }, retries);

      reply.hijack();

      // Disable Nagle's algorithm — prevents OS from batching small SSE chunks
      // into larger TCP packets, causing multi-second delivery delays.
      res.socket?.setNoDelay?.(true);

      // CORS — @fastify/cors onSend hook is skipped after hijack(), set manually.
      // Only echo the Origin if it's in the allow-list; otherwise omit the
      // header entirely (never fall back to a hard-coded origin, since that
      // would let an unrelated site receive credentialed responses).
      const requestOrigin = request.headers.origin;
      const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:3001')
        .split(',').map(o => o.trim()).filter(Boolean);
      const corsOrigin = requestOrigin && allowedOrigins.includes(requestOrigin)
        ? requestOrigin
        : null;

      const headers = {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Request-Id': requestId,
        'X-Model-Used': currentModel,
      };
      if (corsOrigin) {
        headers['Access-Control-Allow-Origin'] = corsOrigin;
        headers['Access-Control-Allow-Credentials'] = 'true';
      }
      res.writeHead(200, headers);

      // Flush headers to client immediately — headers are lazy in Node.js HTTP.
      res.write(': ok\n\n');

      let streamStatus = 'error';
      const usage = createLegacySseUsageObserver();
      let streamedText = '';  // Accumulate for hivemind storage
      let inThoughtBlock = false;
      const isGemma4 = currentModel.startsWith('gemma-4');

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
        for await (const chunk of result.bodyStream) {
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
              if (line.startsWith('data: ') && line.trim() !== 'data: [DONE]') {
                try {
                  const dataObj = JSON.parse(line.slice(6));
                  let parts = dataObj?.candidates?.[0]?.content?.parts;
                  
                  if (parts && parts.length > 0) {
                    const originalLength = parts.length;
                    
                    // 1. Natively strip any parts marked as thought
                    parts = parts.filter(p => !p.thought);
                    
                    if (parts.length === 0) {
                      // If the chunk was ONLY thoughts, drop it entirely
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
                        if (e3 !== -1 && (endIdx === -1 || e3 < endIdx)) { endIdx = e3; tagLen = 10; }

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
                } catch (e) {
                  // Fall through to push original line on parse error
                }
              }
              newLines.push(line);
            }

            if (modified) {
              outputChunk = Buffer.from(newLines.join('\n'));
            }
          }

          // Capture text for hivemind (lightweight — only first 300 chars)
          if (streamedText.length < 300) {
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
          if (!ok) {
            clearTimeout(idleTimer);
            await waitForStreamDrain(res, signal, config.streamIdleTimeoutMs);
            resetIdleTimer();
          }
        }
        signal.throwIfAborted();
        usage.finish();
        if (usage.succeeded) streamStatus = 'success';
      } catch (streamErr) {
        clearTimeout(idleTimer);
        streamStatus = signal.aborted ? 'cancelled' : 'error';
        if (streamErr.code === 'STREAM_DRAIN_TIMEOUT') {
          // A blocked client cannot receive an SSE error frame. Close both ends.
          destroyUpstream();
          res.destroy();
        } else if (!signal.aborted && !res.destroyed && !res.writableEnded) {
          const isIdleTimeout = streamErr.code === 'STREAM_IDLE_TIMEOUT';
          const errMsg = isIdleTimeout ? 'Stream stalled: no data received from provider' : (streamErr.message || 'Unknown stream error');
          const errCode = isIdleTimeout ? 'STREAM_IDLE_TIMEOUT' : 'STREAM_ERROR';
          res.write(`data: ${JSON.stringify({ error: `Stream interrupted: ${errMsg}`, code: errCode })}\n\n`);
        }
      } finally {
        clearTimeout(idleTimer);
        destroyUpstream();
        if (!res.destroyed && !res.writableEnded) res.end();

        requestsTotal.inc({ model: currentModel, status: streamStatus });
        if (streamStatus === 'success') {
          Promise.resolve().then(() => recordSuccess(currentModel, headersLatencyMs)).catch(() => {});
          recordKeySuccess(lastKeyMasked).catch(() => {});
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
              try { hivemindEmbeddingsTotal.inc({ operation: 'store', status: 'success' }); } catch { /* metrics outage */ }
              const vector = r?.embedding?.values;
              if (vector) await storeContext(userEmail, snippet, vector);
            } catch {
              try { hivemindEmbeddingsTotal.inc({ operation: 'store', status: 'failure' }); } catch { /* metrics outage */ }
            }
          })();
        }

        // Log to MongoDB so /v1/usage and /v1/logs include stream requests —
        // without this, stream requests are invisible to analytics even though
        // they count against quota (incrementUserUsage fires in the preHandler).
        logGenerationRequest({
          request_id: requestId,
          model: currentModel,
          api_key_masked: lastKeyMasked,
          latency_ms: Date.now() - wallStart,
          status: streamStatus,
          ...(usage.latest && { usage_metadata: usage.latest }),
          retries,
          prompt_length: promptLength,
          user_email: userEmail,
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
    logGenerationRequest({ request_id: requestId, model: currentModel, api_key_masked: lastKeyMasked, latency_ms: 0, status: exitStatus, retries, prompt_length: promptLength, user_email: userEmail });
    requestsTotal.inc({ model: currentModel ?? 'unknown', status: exitStatus });
    if (userEmail) refundQuota(userEmail, 1).catch(() => {});
    reply.status(503);
    if (deadlineExceeded) {
      return { error: 'Request deadline exceeded', code: 'DEADLINE_EXCEEDED', request_id: requestId };
    }
    return { error: 'All retries exhausted', code: 'RETRIES_EXHAUSTED', request_id: requestId };
  });
}
