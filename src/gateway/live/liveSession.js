import { LIVE_CLOSE, LIVE_ERRORS } from './liveConstants.js';
import { config } from '../../config.js';
import { liveStageShadow } from '../liveStageShadow.js';
import { dictationLimitSample, dictationLimitShadow } from '../dictationLimitShadow.js';
import { assertUpstreamLive } from './liveUpstream.js';
import { ATTACHMENT_FEATURE, buildUsage, parseClientControlFrame, providerUsageFrom, toClientFrame } from './liveFrames.js';
import { ANDROID_RESULT_REASON_EXPLANATIONS } from './androidResultReasons.js';

const OPEN = 1;
const MAX_PENDING_CALLS = 64;
const MAX_FINISHED_CALLS = 1024;
const PENDING_TOOL_IDLE_GRACE_MS = 2 * 60_000;
const MAX_TOOL_REFUSALS = 8;
const MAX_CHECKPOINT_FAILURES = 3;
const MAX_AUTH_FAILURES = 2;
const AUTH_CHECK_TIMEOUT_MS = 5000;
const AUTH_CHECK_TIMED_OUT = Symbol('live auth check timed out');
const CHECKPOINT_TIMEOUT_MS = 5000;
const CHECKPOINT_TIMED_OUT = Symbol('live checkpoint timed out');
const CLOSE_GRACE_MS = 2000;
const CONNECT_TIMEOUT_MS = 10_000;
const POLL_MS = 5;
// A bounded three-second Android PCM frame reservoir tolerates delayed TCP
// delivery without raising the advertised or sustained ingress rates.
const ANDROID_PCM_BURST_SECONDS = 3;
// Transcript cleanup inside the session. The cleanup starts when the final transcript is complete, using
// the same signals the client uses (turn complete, or a quiet period), and never blocks the relay.
const CLEANUP_QUIET_MS = 400;
const CLEANUP_MAX_MS = 8000;
const MAX_CLEANED_CHARS = 32_768;
const MAX_RETAINED_TRANSCRIPT_BYTES = 32 * 1024;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A pending socket callback or an adapter ignoring abort must not hold the relay indefinitely.
async function within(promise, ms, fallback) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => {
      timer = setTimeout(() => resolve(fallback), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function publicUsage(usage) {
  return {
    source: usage.source,
    ...(usage.inputTokens !== undefined && { input_tokens: usage.inputTokens }),
    ...(usage.outputTokens !== undefined && { output_tokens: usage.outputTokens }),
    ...(usage.totalTokens !== undefined && { total_tokens: usage.totalTokens }),
    audio_input_bytes: usage.audioInputBytes,
    audio_output_bytes: usage.audioOutputBytes,
    audio_input_duration_ms: usage.audioInputDurationMs,
    audio_output_duration_ms: usage.audioOutputDurationMs,
  };
}

/**
 * Runs one Live session on an accepted WebSocket. Transport-agnostic: `socket`
 * only needs the `ws` WebSocket surface (send, close, terminate, ping,
 * bufferedAmount, readyState, on, once). The session is finalized exactly once.
 *
 * Outcomes written to the ledger:
 *   SUCCEEDED   client close frame, provider clean end, max duration reached
 *   FAILED      provider failed to connect or ended uncleanly
 *   CANCELLED   client gone, drain, revocation, expiry, idle, violations, slow consumer
 *   UNRESOLVED  the provider side could not be confirmed stopped in time
 */
export function runLiveSession({ socket, handle, authExpiresAt, upstream, durability, deps, log = () => {} }) {
  assertUpstreamLive(upstream);
  const { limits } = handle;
  const cleanupEnabled = deps.cleanup?.supports(handle) === true;
  const androidWorkflowNegotiated = handle.product === 'flow_android' && handle.operation === 'android_voice' && handle.tools?.includes('android_workflow');
  const controlLimits = { ...limits, maxCleanupSystemBytes: deps.cleanup?.maxSystemBytes?.(handle), allowAndroidToolResultReason: androidWorkflowNegotiated === true };
  const now = deps.now ?? Date.now;
  const toolNames = new Set(handle.tools);
  const startedAt = now();
  const sessionEndsAt = startedAt + limits.maxSessionMs;

  let phase = 'hello'; // hello, connecting, open, closing
  let closed = false;
  let authExp = authExpiresAt;
  let warnedFor = 0;
  let lastActivity = startedAt;
  let alive = true;
  let inBytes = 0;
  let outBytes = 0;
  let providerUsage = null;
  let lastCheckpointKey = '';
  let checkpointSeq = 0;
  let checkpointFailures = 0;
  let authFailures = 0;
  let checkpointing = false;
  let pendingCheckpoint = null;
  let authChecking = false;
  let reauthorizing = false;
  let connectPromise = null;
  const connectController = new AbortController();
  let windowStart = now();
  let windowFrames = 0;
  let windowBytes = 0;
  // Android PCM arrives in device/network batches, not at perfectly spaced
  // sampling intervals. Real paced clients have delivered 57 and 75 frames in
  // one observation window after network buffering. Allow bounded audio burst
  // credit but retain the original refill rate, byte budget and control burst.
  const rateFrameBurstCapacity = limits.maxFramesPerSecond * ANDROID_PCM_BURST_SECONDS;
  let rateFramesAvailable = rateFrameBurstCapacity;
  let rateControlFramesAvailable = limits.maxFramesPerSecond;
  let rateBytesAvailable = limits.maxBytesPerSecond;
  let rateRefilledAt = startedAt;
  let rateDenialReason = 'rate_limited';
  let pendingInbound = 0;
  let pendingInboundBytes = 0;
  let inbound = Promise.resolve();
  const pendingCalls = new Map();
  const finishedCalls = new Map();
  const cancelledCalls = new Map();
  const refusedToolCalls = new Set();
  const toolWarnings = new Set();
  let providerGoAwaySent = false;
  let attachmentMode=false;
  let audioStreamOpen=false;
  const androidVoice = handle.product === "flow_android" && handle.operation === "android_voice";
  const interactiveVoice = androidVoice || handle.operation === "flow_voice";
  // Android-only transport telemetry. Counters and relative durations, never
  // audio, transcript, tool payload, provider error text or account identifiers.
  const voiceMetrics = androidVoice ? {
    inputFrames: 0, outputFrames: 0,
    maxInboundFrames: 0, maxInboundBytes: 0,
    maxArrivalWindowFrames: 0, maxArrivalWindowBytes: 0,
    maxOutboundFrames: 0, maxOutboundBytes: 0, maxBufferedBytes: 0,
    discardedOutputFrames: 0, discardedOutputBytes: 0, droppedProviderFrames: 0,
    maxUpstreamSendMs: 0, activityEndToAudioCount: 0,
    activityEndToAudioTotalMs: 0, activityEndToAudioMaxMs: 0,
  } : null;
  let readyAtMs = null;
  let firstInputAt = null;
  let firstProviderAudioAt = null;
  let currentActivity = false;
  let activityOutputSeen = false;
  let activityEndedAt = null;
  let attachmentsForwarded=0;
  const attachmentIds=new Set();
  let cleanupSpec = null;
  let cleanupState = 'idle'; // idle, running, done
  let cleanupQuiet = null;
  let cleanupController;
  let interimPending = false;
  let finals = '';
  let finalBytes = 0;
  const queue = [];
  const beforeReady = [];
  let beforeReadyBytes = 0;
  let queuedBytes = 0;
  let activeOutbound = null;
  let pumping = false;
  let flushing = false;
  let notifyFlushed;
  const timers = [];
  let finishResult;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });

  // ---- outbound: bounded queue with backpressure --------------------------

  function writable() { return socket.readyState === OPEN; }

  function rawSend(data, binary, timeoutMs = limits.slowConsumerMs) {
    return new Promise(resolve => {
      if (!writable()) return resolve(false);
      const settle = ok => {
        clearTimeout(timer);
        socket.off('close', onClose);
        resolve(ok);
      };
      const onClose = () => settle(false);
      const timer = setTimeout(onClose, timeoutMs);
      socket.once('close', onClose);
      try { socket.send(data, { binary }, error => settle(!error)); } catch { settle(false); }
    });
  }

  async function waitBelowHighWater(item) {
    const deadline = Date.now() + limits.slowConsumerMs;
    while (socket.bufferedAmount > limits.highWaterBytes) {
      if (item.discarded) return true;
      if (voiceMetrics) voiceMetrics.maxBufferedBytes = Math.max(voiceMetrics.maxBufferedBytes, socket.bufferedAmount);
      if ((closed && !flushing) || !writable() || Date.now() >= deadline) return false;
      await sleep(POLL_MS);
    }
    return true;
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    let sent = false;
    try {
      while (queue.length > 0 && (!closed || flushing)) {
        const item = queue.shift();
        activeOutbound = item;
        queuedBytes -= item.size;
        const available = await waitBelowHighWater(item);
        // An interruption can invalidate PCM that has not been handed to the
        // socket, including the item waiting for its high-water mark to clear.
        if (item.discarded) { activeOutbound = null; continue; }
        item.sending = true;
        if (!available || (closed && !flushing) || !await rawSend(item.data, item.binary)) {
          if (!closed) finish({ code: LIVE_CLOSE.SLOW_CONSUMER, errorCode: 'SLOW_CONSUMER', status: 'CANCELLED', reason: 'slow_consumer', graceful: false });
          return;
        }
        activeOutbound = null;
      }
      sent = queue.length === 0;
    } finally {
      activeOutbound = null;
      pumping = false;
      notifyFlushed?.(sent);
    }
  }

  function enqueue(data, binary = false) {
    if (closed) return false;
    const size = binary ? data.length : Buffer.byteLength(data);
    if (queue.length >= limits.maxQueueFrames || queuedBytes + size > limits.maxQueueBytes) {
      finish({ code: LIVE_CLOSE.SLOW_CONSUMER, errorCode: 'SLOW_CONSUMER', status: 'CANCELLED', reason: 'slow_consumer', graceful: false });
      return false;
    }
    queue.push({ data, binary, size });
    queuedBytes += size;
    if (voiceMetrics) {
      voiceMetrics.maxOutboundFrames = Math.max(voiceMetrics.maxOutboundFrames, queue.length + (activeOutbound ? 1 : 0));
      voiceMetrics.maxOutboundBytes = Math.max(voiceMetrics.maxOutboundBytes, queuedBytes + (activeOutbound?.size ?? 0));
      voiceMetrics.maxBufferedBytes = Math.max(voiceMetrics.maxBufferedBytes, socket.bufferedAmount || 0);
    }
    void pump();
    return true;
  }

  const sendJson = frame => enqueue(JSON.stringify(frame));

  function discardInterruptedAudio() {
    if (!voiceMetrics) return;
    if (activeOutbound?.binary && !activeOutbound.sending && !activeOutbound.discarded) {
      activeOutbound.discarded = true;
      voiceMetrics.discardedOutputFrames++;
      voiceMetrics.discardedOutputBytes += activeOutbound.size;
    }
    // Preserve all ordered control/transcript/tool frames; only old, unsent
    // audio from the explicitly interrupted turn is removed.
    for (let i = queue.length - 1; i >= 0; i--) {
      if (!queue[i].binary) continue;
      const [item] = queue.splice(i, 1);
      queuedBytes -= item.size;
      voiceMetrics.discardedOutputFrames++;
      voiceMetrics.discardedOutputBytes += item.size;
    }
  }

  function observeAndroidOutput(out) {
    if (!voiceMetrics) return;
    const time = now();
    if (out.binary) {
      voiceMetrics.outputFrames++;
      firstProviderAudioAt ??= time;
      if (currentActivity) activityOutputSeen = true;
      if (activityEndedAt !== null) {
        const elapsed = Math.max(0, time - activityEndedAt);
        voiceMetrics.activityEndToAudioCount++;
        voiceMetrics.activityEndToAudioTotalMs += elapsed;
        voiceMetrics.activityEndToAudioMaxMs = Math.max(voiceMetrics.activityEndToAudioMaxMs, elapsed);
        activityEndedAt = null;
      }
    } else if (out.json?.type === 'voice_activity') {
      if (out.json.phase === 'start') {
        currentActivity = true; activityOutputSeen = false; activityEndedAt = null;
      } else {
        if (currentActivity && !activityOutputSeen) activityEndedAt = time;
        currentActivity = false;
      }
    } else if (out.json?.type === 'interrupted' || out.json?.type === 'turn_complete') {
      // Never reuse an end timestamp across an interrupted/completed turn.
      activityEndedAt = null;
      if (out.json.type === 'interrupted') discardInterruptedAudio();
    }
  }

  async function flushQueue(timeoutMs) {
    if (!pumping) return queue.length === 0;
    // Stop accepting new frames while still allowing the existing pump to deliver the final burst.
    flushing = true;
    try {
      return await within(new Promise(resolve => { notifyFlushed = resolve; }), timeoutMs, false);
    } finally {
      flushing = false;
      notifyFlushed = undefined;
    }
  }

  // ---- finish: the single exit path ---------------------------------------

  function finish(options) {
    if (closed) return finishResult;
    closed = true;
    finishResult = doFinish(options).catch(error => {
      const timedOut = error?.code === 'LIVE_FINALIZE_TIMEOUT';
      log('live_finish_failed', { session_id: handle.sessionId, code: timedOut ? 'LIVE_FINALIZE_TIMEOUT' : 'LIVE_FINALIZE_FAILED' });
      return { status: 'UNRESOLVED', reason: timedOut ? 'finalize_timeout' : 'finalize_failed' };
    }).then(result => {
      if (voiceMetrics) {
        try {
          log('live_android_terminal', {
            product: 'flow_android', operation: 'android_voice', status: result.status,
            reason: result.reason, ...(Number.isInteger(result.closeCode) && { closeCode: result.closeCode }),
            durationMs: Math.max(0, now() - startedAt), ...voiceMetrics,
            inputBytes: inBytes, providerOutputBytes: outBytes,
            ...(firstProviderAudioAt !== null && readyAtMs !== null && { firstProviderAudioAfterReadyMs: Math.max(0, firstProviderAudioAt - readyAtMs) }),
            ...(firstProviderAudioAt !== null && firstInputAt !== null && firstProviderAudioAt >= firstInputAt &&
              { firstProviderAudioAfterFirstInputMs: firstProviderAudioAt - firstInputAt }),
          });
        } catch { /* Metrics must not affect finalization or close. */ }
      }
      resolveDone(result); return result;
    });
    return finishResult;
  }

  async function doFinish({ code, errorCode, status, reason, graceful, socketGone = false }) {
    for (const timer of timers) clearInterval(timer);
    clearTimeout(cleanupQuiet);
    cleanupController?.abort();
    beforeReady.length = 0;
    beforeReadyBytes = 0;
    const wasConnecting = phase === 'connecting';
    const wasOpen = phase === 'open';
    phase = 'closing';
    // Stop the provider immediately while the socket drains its final transcript.
    const stopped = wasOpen || wasConnecting ? stopUpstream(wasConnecting) : true;
    const reportRelease = handle.operation === 'flow_live' || handle.operation === 'dictation_live';
    let pendingClose = false;

    if (!socketGone && writable()) {
      if (graceful && !await flushQueue(Math.min(limits.slowConsumerMs, 2000)) && status === 'SUCCEEDED') {
        status = 'CANCELLED';
        reason = 'slow_consumer';
        code = LIVE_CLOSE.SLOW_CONSUMER;
        errorCode = 'SLOW_CONSUMER';
      }
      if (errorCode) {
        await rawSend(JSON.stringify({ type: 'closing', code: errorCode, message: LIVE_ERRORS[errorCode] ?? LIVE_ERRORS.GATEWAY_UNAVAILABLE, close_code: code }), false, 500);
      }
      pendingClose = reportRelease && graceful && code === LIVE_CLOSE.NORMAL;
      if (!pendingClose) closeSocket(code, errorCode ?? 'normal');
    }
    queue.length = 0;

    // Stop the provider side and only report a known outcome if that is confirmed.
    // A close alone is ambiguous on loss. The optional release acknowledgement is
    // emitted only after durable accounting and both exact-token releases succeed.
    const timeout = pendingClose && setTimeout(() => {
      if (writable()) closeSocket(LIVE_CLOSE.UNAVAILABLE, 'GATEWAY_UNAVAILABLE');
    }, limits.upstreamCloseTimeoutMs + CLOSE_GRACE_MS);
    let released = false;
    try {
      const confirmed = await stopped;
      const finalStatus = confirmed ? status : 'UNRESOLVED';
      // File discussion diagnostics are fixed stage/status counters only. No
      // attachment id, contents, user/session identifiers, or provider error text.
      if(attachmentMode)try{log('live_attachment_terminal',{operation:'flow_voice',status:finalStatus,reason,close_code:code,forwarded:attachmentsForwarded});}catch{/* telemetry cannot change settlement */}
      const usage = buildUsage({ inBytes, outBytes, provider: providerUsage });
      const terminal = await durability.finalize(handle, {
        status: finalStatus,
        reason: confirmed ? reason : `${reason}_unconfirmed`,
        usage,
        latencyMs: Math.max(0, now() - startedAt),
      });
      try {
        const observer = deps.dictationLimitShadow ?? (config.gatewayDecisionShadowEnabled ? dictationLimitShadow : null);
        if (observer) observer.observe(dictationLimitSample({ product: handle.product, operation: handle.operation,
          inBytes, wasOpen, confirmed, reason }));
      } catch { /* Never change settlement or socket shutdown. */ }
      released = confirmed && terminal?.released === true;
      if (pendingClose && released && writable()) {
        await rawSend(JSON.stringify({ type: 'released', state: finalStatus }), false, 500);
      }
      return { status: finalStatus, reason, closeCode: code };
    } finally {
      clearTimeout(timeout);
      if (pendingClose && writable()) closeSocket(released ? code : LIVE_CLOSE.UNAVAILABLE, released ? 'normal' : 'GATEWAY_UNAVAILABLE');
    }
  }

  function closeSocket(code, reason) {
    try { socket.close(code, reason); } catch { /* already closing */ }
    const timer = setTimeout(() => { try { socket.terminate(); } catch { /* gone */ } }, CLOSE_GRACE_MS);
    timer.unref?.();
    socket.once('close', () => clearTimeout(timer));
  }

  async function stopUpstream(wasConnecting) {
    const stop = (async () => {
      try {
        if (wasConnecting) {
          connectController.abort();
          upstream.abort();
          await connectPromise?.catch(() => {});
        } else {
          await upstream.close();
        }
        return true;
      } catch {
        return false;
      }
    })();
    const ok = await within(stop, limits.upstreamCloseTimeoutMs, false);
    if (!ok) { try { upstream.abort(); } catch { /* best effort */ } }
    return ok;
  }

  // ---- inbound -------------------------------------------------------------

  function violation(code, errorCode, reason) {
    finish({ code, errorCode, status: 'CANCELLED', reason, graceful: false });
  }

  function withinRate(size, isBinary) {
    const t = now();
    if (t - windowStart >= 1000) { windowStart = t; windowFrames = 0; windowBytes = 0; }
    windowFrames += 1;
    windowBytes += size;
    if (!androidVoice) return windowFrames <= limits.maxFramesPerSecond && windowBytes <= limits.maxBytesPerSecond;

    // Observe the former fixed arrival window even though the decision uses
    // a token bucket. An actual rejection gets a safe, specific reason and
    // aggregate arrival counts in the Android terminal diagnostic.
    voiceMetrics.maxArrivalWindowFrames = Math.max(voiceMetrics.maxArrivalWindowFrames, windowFrames);
    voiceMetrics.maxArrivalWindowBytes = Math.max(voiceMetrics.maxArrivalWindowBytes, windowBytes);
    if (t > rateRefilledAt) {
      const elapsedSeconds = (t - rateRefilledAt) / 1000;
      rateFramesAvailable = Math.min(rateFrameBurstCapacity,
        rateFramesAvailable + elapsedSeconds * limits.maxFramesPerSecond);
      rateControlFramesAvailable = Math.min(limits.maxFramesPerSecond,
        rateControlFramesAvailable + elapsedSeconds * limits.maxFramesPerSecond);
      rateBytesAvailable = Math.min(limits.maxBytesPerSecond,
        rateBytesAvailable + elapsedSeconds * limits.maxBytesPerSecond);
      rateRefilledAt = t;
    }
    if (rateFramesAvailable < 1 || (!isBinary && rateControlFramesAvailable < 1)) {
      rateDenialReason = 'frame_rate_limited';
      return false;
    }
    if (rateBytesAvailable < size) {
      rateDenialReason = 'byte_rate_limited';
      return false;
    }
    rateFramesAvailable -= 1;
    if (!isBinary) rateControlFramesAvailable -= 1;
    rateBytesAvailable -= size;
    return true;
  }

  socket.on('message', (data, isBinary) => {
    if (closed) return;
    const buffer = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
    // Oversize is reported as such before the rate limit is considered.
    if (buffer.length > (isBinary ? limits.maxAudioFrameBytes : limits.maxMessageBytes)) {
      return violation(LIVE_CLOSE.TOO_BIG, 'FRAME_TOO_LARGE', 'frame_too_large');
    }
    if (!withinRate(buffer.length, isBinary)) return violation(LIVE_CLOSE.RATE_LIMITED, 'RATE_LIMITED', rateDenialReason);
    if (pendingInbound >= limits.maxQueueFrames) return violation(LIVE_CLOSE.RATE_LIMITED, 'RATE_LIMITED', 'inbound_backlog');
    if (androidVoice && pendingInboundBytes + buffer.length > limits.maxQueueBytes) {
      return violation(LIVE_CLOSE.RATE_LIMITED, 'RATE_LIMITED', 'inbound_byte_backlog');
    }
    pendingInbound += 1;
    if (voiceMetrics) {
      pendingInboundBytes += buffer.length;
      voiceMetrics.maxInboundFrames = Math.max(voiceMetrics.maxInboundFrames, pendingInbound);
      voiceMetrics.maxInboundBytes = Math.max(voiceMetrics.maxInboundBytes, pendingInboundBytes);
    }
    inbound = inbound.then(() => (isBinary ? onAudio(buffer) : onControl(buffer.toString('utf8'))))
      .catch(() => finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'upstream_send_failed', graceful: false }))
      .finally(() => { pendingInbound -= 1; if (voiceMetrics) pendingInboundBytes -= buffer.length; });
  });
  socket.on('pong', () => { alive = true; });
  socket.on('error', () => {});
  socket.on('close', () => {
    if (!closed) finish({ code: LIVE_CLOSE.NORMAL, status: 'CANCELLED', reason: 'client_disconnected', graceful: false, socketGone: true });
  });

  async function onAudio(buffer) {
    if (closed) return;
    if (phase !== 'open') return violation(LIVE_CLOSE.INVALID_FRAME, 'INVALID_FRAME', 'audio_out_of_order');
    if (buffer.length > limits.maxAudioFrameBytes) return violation(LIVE_CLOSE.TOO_BIG, 'FRAME_TOO_LARGE', 'frame_too_large');
    // 16-bit PCM: an empty or odd-length chunk cannot be valid audio.
    if (buffer.length === 0 || buffer.length % 2 !== 0) return violation(LIVE_CLOSE.INVALID_FRAME, 'INVALID_FRAME', 'bad_audio_frame');
    if (inBytes + buffer.length > limits.maxInputBytesTotal) {
      return finish({ code: LIVE_CLOSE.SESSION_LIMIT, errorCode: 'SESSION_LIMIT', status: 'CANCELLED', reason: 'input_budget', graceful: true });
    }
    inBytes += buffer.length;
    if (voiceMetrics) { voiceMetrics.inputFrames++; firstInputAt ??= now(); }
    await sendUpstream({ type: 'audio', data: buffer });
    if(!closed&&interactiveVoice)audioStreamOpen=true;
  }

  async function sendUpstream(frame, { countsActivity = true } = {}) {
    const began = voiceMetrics ? now() : 0;
    let sent;
    try { sent = await within(upstream.sendFrame(frame).then(() => true), limits.slowConsumerMs, false); }
    finally {
      if (voiceMetrics) voiceMetrics.maxUpstreamSendMs = Math.max(voiceMetrics.maxUpstreamSendMs, Math.max(0, now() - began));
    }
    if (!sent && !closed) finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'upstream_send_timeout', graceful: false });
    if (sent && countsActivity && !closed && phase === 'open' && frame.type !== 'audio_end') lastActivity = now();
  }

  async function onControl(text) {
    if (closed) return;
    const parsed = parseClientControlFrame(text, controlLimits);
    if (!parsed.ok) {
      return parsed.code === 'FRAME_TOO_LARGE'
        ? violation(LIVE_CLOSE.TOO_BIG, 'FRAME_TOO_LARGE', 'frame_too_large')
        : violation(LIVE_CLOSE.INVALID_FRAME, 'INVALID_FRAME', 'invalid_frame');
    }
    const { frame } = parsed;
    if (phase === 'hello') {
      if (frame.type !== 'hello') return violation(LIVE_CLOSE.INVALID_FRAME, 'INVALID_FRAME', 'hello_required');
      if (frame.session_id !== handle.sessionId || frame.installation_id !== handle.installationId) {
        return violation(LIVE_CLOSE.FORBIDDEN, 'FORBIDDEN', 'binding_mismatch');
      }
      return connect();
    }
    if (phase !== 'open') return violation(LIVE_CLOSE.INVALID_FRAME, 'INVALID_FRAME', 'frame_before_ready');

    switch (frame.type) {
      case 'ping':
        return sendJson({ type: 'pong', ...(frame.id && { id: frame.id }) });
      case 'close':
        return finish({ code: LIVE_CLOSE.NORMAL, status: 'SUCCEEDED', reason: 'client_close', graceful: true });
      case 'reauth':
        // Verification may perform storage I/O; never put it ahead of Stop or audio.
        void reauthorize(frame.access_token).catch(() => {
          if (!closed) violation(LIVE_CLOSE.UNAVAILABLE, 'GATEWAY_UNAVAILABLE', 'reauth_unavailable');
        });
        return;
      case 'tool_result': {
        if (cancelledCalls.get(frame.call_id) === frame.name || finishedCalls.get(frame.call_id) === frame.name) return;
        const pending = pendingCalls.get(frame.call_id);
        const name = pending?.name;
        if (name === undefined || name !== frame.name) return violation(LIVE_CLOSE.INVALID_FRAME, 'INVALID_FRAME', 'unknown_tool_call');
        if (!toolNames.has(name)) return violation(LIVE_CLOSE.INVALID_FRAME, 'TOOL_NOT_ALLOWED', 'tool_not_allowed');
        if (finishedCalls.size >= MAX_FINISHED_CALLS) return violation(LIVE_CLOSE.INVALID_FRAME, 'TOOL_BUSY', 'tool_capacity_exceeded');
        pendingCalls.delete(frame.call_id);
        finishedCalls.set(frame.call_id, name);
        if (androidWorkflowNegotiated && name === 'android_workflow' && frame.response.reason) {
          const {status,reason} = frame.response;
          // Never forward a client-authored explanation, just a fixed
          // categorical diagnostic. Completion remains only a local receipt.
          return sendUpstream({...frame,response:{status,reason,
            explanation:ANDROID_RESULT_REASON_EXPLANATIONS[reason]}});
        }
        return sendUpstream(frame);
      }
      case 'audio_end':
        if (androidVoice && frame.cleanup) return violation(LIVE_CLOSE.INVALID_FRAME,'INVALID_FRAME','cleanup_not_allowed');
        if (frame.cleanup && cleanupEnabled && cleanupState === 'idle') { cleanupSpec = frame.cleanup; armCleanupQuiet(); }
        // Older Flow desktop versions could emit another audioStreamEnd after
        // mute when attaching a file. Do not forward a terminator for an absent
        // stream. Dictation and other product operations retain their contract.
        if(interactiveVoice){if(!audioStreamOpen)return;audioStreamOpen=false;}
        return sendUpstream({ type: 'audio_end' });
      case 'attachment': {
        if(handle.operation!=='flow_voice')return violation(LIVE_CLOSE.INVALID_FRAME,'INVALID_FRAME','attachment_not_allowed');
        if(attachmentIds.has(frame.id))return;
        if(pendingCalls.size||attachmentIds.size>=4)return sendJson({type:'attachment_result',id:frame.id,status:pendingCalls.size?'busy':'limit'});
        attachmentIds.add(frame.id);attachmentMode=true;
        // If a legacy client omitted the end of its active microphone stream,
        // flush exactly once before delivering the file on this same session.
        if(audioStreamOpen){audioStreamOpen=false;await sendUpstream({type:'audio_end'});if(closed)return;}
        await sendUpstream(frame);
        if(!closed){attachmentsForwarded++;try{log('live_attachment_forwarded',{operation:'flow_voice',forwarded:attachmentsForwarded});}catch{/* telemetry cannot change delivery */}sendJson({type:'attachment_result',id:frame.id,status:'sent'});}
        return;
      }
      case 'video':
      case 'text':
        if (androidVoice) return violation(LIVE_CLOSE.INVALID_FRAME,'INVALID_FRAME','audio_only');
        return sendUpstream(frame);
      default:
        return violation(LIVE_CLOSE.INVALID_FRAME, 'INVALID_FRAME', 'invalid_frame');
    }
  }

  // ---- upstream ------------------------------------------------------------

  async function connect() {
    const helloAt = now();
    const observer = deps.stageShadow ?? (config.gatewayDecisionShadowEnabled ? liveStageShadow : null);
    let observed = false;
    const setup = success => {
      if (observed || closed || !observer || handle.product !== 'coatcard') return;
      observed = true;
      try { observer.observe(success ? 'setup_ok' : 'setup_failed'); }
      catch { /* A report never affects the socket. */ }
    };
    phase = 'connecting';
    clearTimeout(helloTimer);
    upstream.onFrame(onUpstreamFrame);
    // Include credential loading and provider setup, even before heartbeat and idle timers start.
    const connectTimer = setTimeout(() => {
      setup(false);
      finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'upstream_connect_timeout', graceful: false });
    }, Math.min(CONNECT_TIMEOUT_MS, limits.maxSessionMs));
    try {
      connectPromise = upstream.connect({ signal: connectController.signal });
      await connectPromise;
    } catch {
      setup(false);
      if (!closed) finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'upstream_connect_failed', graceful: false });
      return;
    } finally {
      clearTimeout(connectTimer);
    }
    if (closed) return;
    setup(true);
    phase = 'open';
    lastActivity = now();
    if (voiceMetrics) readyAtMs = lastActivity;
    startTimers();
    sendJson({
      type: 'ready',
      session_id: handle.sessionId,
      expires_at: new Date(sessionEndsAt).toISOString(),
      auth_expires_at: new Date(authExp).toISOString(),
      features: [...(cleanupEnabled?['cleanup']:[]),...(handle.operation==='flow_voice'?[ATTACHMENT_FEATURE]:[])],
      limits: {
        max_audio_frame_bytes: limits.maxAudioFrameBytes,
        max_message_bytes: limits.maxMessageBytes,
        max_frames_per_second: limits.maxFramesPerSecond,
        max_bytes_per_second: limits.maxBytesPerSecond,
        heartbeat_ms: limits.heartbeatMs,
        idle_timeout_ms: limits.idleTimeoutMs,
        ...(androidWorkflowNegotiated && {android_tool_result_reason_v1:true}),
      },
    });
    if (!closed) {
      const readyAt = now();
      try {
        log('live_ready', {
          session_id: handle.sessionId,
          ...(androidVoice && { product: 'flow_android', operation: 'android_voice' }),
          readyMs: Math.max(0, readyAt - startedAt),
          connectMs: Math.max(0, readyAt - helloAt),
        });
      } catch { /* Telemetry must not interrupt delivery. */ }
    }
    // The ready frame is already in the ordered output queue. Dispatch any
    // bounded setup-adjacent output through the normal delivery path now.
    for (const out of beforeReady.splice(0)) {
      if (closed) break;
      deliverUpstreamFrame(out);
    }
    beforeReadyBytes = 0;
  }

  function onUpstreamFrame(frame) {
    if (closed || phase === 'closing') return;
    if (frame?.type === 'provider_going_away') {
      if (phase === 'open' && !providerGoAwaySent) {
        providerGoAwaySent = true;
        sendJson({ type: 'warning', code: 'PROVIDER_GOING_AWAY' });
      }
      return;
    }
    if (frame?.type === 'end') {
      return frame.clean === true
        ? finish({ code: LIVE_CLOSE.NORMAL, status: 'SUCCEEDED', reason: 'upstream_closed', graceful: true })
        : finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'upstream_failed', graceful: false });
    }
    const counters = providerUsageFrom(frame);
    if (counters) { providerUsage = { ...providerUsage, ...counters }; return; }
    if(frame?.type==='voice_activity'&&!interactiveVoice)return;
    const out = toClientFrame(frame, { maxMessageBytes: limits.maxMessageBytes, toolNames, allowVoiceActivity:interactiveVoice, allowAndroidWorkflowArgs:androidWorkflowNegotiated === true });
    if (!out) {
      if (voiceMetrics) { voiceMetrics.droppedProviderFrames++; return; }
      return log('live_upstream_frame_dropped', { session_id: handle.sessionId, type: typeof frame?.type === 'string' ? frame.type : 'unknown' });
    }
    if (phase === 'connecting') {
      const size = out.binary?.length ?? Buffer.byteLength(JSON.stringify(out.json ?? out));
      if (beforeReady.length >= limits.maxQueueFrames || beforeReadyBytes + size > limits.maxQueueBytes) {
        return finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'early_output_capacity', graceful: false });
      }
      beforeReady.push(out);
      beforeReadyBytes += size;
      return;
    }
    if (phase === 'open') deliverUpstreamFrame(out);
  }

  function refuseProviderTool(callId, name, code, message) {
    if (pendingCalls.has(callId) || refusedToolCalls.has(callId) || cancelledCalls.has(callId) || finishedCalls.has(callId)) return;
    if (refusedToolCalls.size >= MAX_TOOL_REFUSALS) {
      return finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'tool_capacity_exceeded', graceful: false });
    }
    refusedToolCalls.add(callId);
    if (!toolWarnings.has(code)) {
      toolWarnings.add(code);
      sendJson({ type: 'warning', code });
    }
    if (closed) return;
    // The provider owns the refused call. No arguments or tool output leave the relay.
    void sendUpstream({ type: 'tool_result', call_id: callId, name, response: { error: message } }, { countsActivity: false })
      .catch(() => { if (!closed) finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'tool_refusal_send_failed', graceful: false }); });
  }

  function deliverUpstreamFrame(out) {
    if (out.denied) return refuseProviderTool(out.callId, out.name, out.denied, out.denied==='TOOL_INVALID_ARGS'?'Invalid or oversized native tool arguments. Check the function schema.':'This tool was not negotiated for the Live session.');
    observeAndroidOutput(out);
    if (out.binary) {
      outBytes += out.binary.length;
      if (enqueue(out.binary, true) && phase === 'open' && out.binary.length % 2 === 0) lastActivity = now();
      return;
    }
    trackCleanup(out.json);
    if (out.json.type === 'tool_call') {
      const { call_id, name } = out.json;
      if(attachmentMode)return refuseProviderTool(call_id,name,'TOOL_DISABLED_FOR_ATTACHMENTS','Tools are disabled for this file discussion. Answer using the attached data and conversation only.');
      // Do not overwrite an active call or send more than one refusal for an ID.
      if (pendingCalls.has(call_id) || refusedToolCalls.has(call_id) || cancelledCalls.has(call_id) || finishedCalls.has(call_id)) return;
      if (pendingCalls.size >= MAX_PENDING_CALLS) {
        return refuseProviderTool(call_id, name, 'TOOL_BUSY', 'Live tool capacity is busy. This request was not run.');
      }
      pendingCalls.set(call_id, { name, idleGraceUntil: now() + PENDING_TOOL_IDLE_GRACE_MS });
    }
    if (out.json.type === 'tool_cancel') {
      for (const id of out.json.call_ids) {
        const call = pendingCalls.get(id);
        if (finishedCalls.has(id) || refusedToolCalls.has(id) || cancelledCalls.has(id)) continue;
        pendingCalls.delete(id);
        // Preserve a cancellation tombstone even if the provider's call frame arrives later.
        cancelledCalls.set(id, call?.name ?? null);
        if (cancelledCalls.size > MAX_FINISHED_CALLS) return finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode:'UPSTREAM_FAILED', status:'FAILED', reason:'tool_capacity_exceeded', graceful:false });
      }
    }
    const carriesText = (out.json.type === 'text' || out.json.type === 'transcript') && out.json.text.trim().length > 0;
    if (enqueue(JSON.stringify(out.json)) && phase === 'open' && (carriesText || out.json.type === 'tool_call')) lastActivity = now();
  }

  // ---- transcript cleanup ---------------------------------------------------

  function armCleanupQuiet() {
    clearTimeout(cleanupQuiet);
    if (!finals.trim() || interimPending || cleanupState !== 'idle') return;
    cleanupQuiet = setTimeout(startCleanup, CLEANUP_QUIET_MS);
    cleanupQuiet.unref?.();
  }

  function trackCleanup(frame) {
    if (!cleanupEnabled || cleanupState === 'done') return;
    if (frame?.type === 'transcript' && frame.role === 'input' && typeof frame.text === 'string') {
      if (frame.final === true) {
        const replaces = finals && frame.text.startsWith(finals);
        const incoming = frame.text.length > MAX_RETAINED_TRANSCRIPT_BYTES ? Infinity : Buffer.byteLength(frame.text, 'utf8');
        const nextBytes = (replaces ? 0 : finalBytes) + incoming;
        if (nextBytes > MAX_RETAINED_TRANSCRIPT_BYTES) {
          // Abandon optional cleanup, never deliver a cleaned fragment or
          // interfere with forwarding any of the original transcript frames.
          clearTimeout(cleanupQuiet);
          cleanupController?.abort();
          cleanupState = 'done';
          cleanupSpec = null;
          finals = '';
          finalBytes = 0;
          return;
        }
        finals = replaces ? frame.text : finals + frame.text;
        finalBytes = nextBytes;
        interimPending = false;
      } else if (frame.text) {
        interimPending = true;
      }
      if (cleanupState === 'running') {
        if (interimPending || finals.trim() !== cleanupSpec.source) cleanupController.abort();
        return;
      }
      if (cleanupSpec && frame.finished) startCleanup();
      else if (cleanupSpec) armCleanupQuiet();
    } else if (frame?.type === 'turn_complete' && cleanupSpec) {
      // The last final may have arrived just before audio_end. Announce cleanup before
      // forwarding turn_complete, so the client can wait rather than starting a second call.
      startCleanup();
    }
  }

  function startCleanup() {
    clearTimeout(cleanupQuiet);
    const transcript = finals.trim();
    if (closed || cleanupState !== 'idle' || !cleanupSpec || !transcript || interimPending) return;
    cleanupState = 'running';
    cleanupSpec.source = transcript;
    cleanupController = new AbortController();
    const { signal } = cleanupController;
    sendJson({ type: 'cleanup_started' });
    const { system, tooLarge } = cleanupSpec;
    const run = Promise.resolve().then(() => tooLarge || signal.aborted
      ? null : deps.cleanup.run({ handle, system, transcript, signal }));
    const cancelled = new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
    const timeout = setTimeout(() => cleanupController.abort(), CLEANUP_MAX_MS);
    Promise.race([run, cancelled])
      .catch(() => null)
      .then(result => {
        clearTimeout(timeout);
        cleanupState = 'done';
        cleanupSpec = null;
        finals = '';
        finalBytes = 0;
        if (closed) return;
        const text = signal.aborted ? null : result?.text;
        const usable = typeof text === 'string' && text.trim().length > 0 && text.length <= MAX_CLEANED_CHARS;
        const usage = result?.usage;
        const counters = usable && usage ? {
          ...(Number.isSafeInteger(usage.input_tokens) && { input_tokens: usage.input_tokens }),
          ...(Number.isSafeInteger(usage.output_tokens) && { output_tokens: usage.output_tokens }),
        } : {};
        // A missing text tells the client to stop waiting and clean the transcript itself.
        sendJson({ type: 'cleaned', source: transcript, text: usable ? text : null,
          ...(Object.keys(counters).length > 0 && { usage: counters }) });
      });
  }

  // ---- timers: expiry, heartbeat, idle, revocation, checkpoints -------------

  const helloTimer = setTimeout(() => {
    if (phase === 'hello') violation(LIVE_CLOSE.IDLE_TIMEOUT, 'IDLE_TIMEOUT', 'hello_timeout');
  }, limits.helloTimeoutMs);
  timers.push(helloTimer);

  function startTimers() {
    const every = (ms, fn) => timers.push(setInterval(fn, ms));
    const tickMs = Math.max(5, Math.min(1000, Math.floor(Math.min(
      limits.idleTimeoutMs, limits.reauthGraceMs, limits.reauthWarnMs, limits.maxSessionMs) / 4)));
    every(tickMs, tick);
    every(limits.heartbeatMs, heartbeat);
    every(limits.revocationCheckMs, checkAuthorization);
    every(limits.checkpointIntervalMs, checkpoint);
  }

  function tick() {
    if (closed) return;
    const t = now();
    if (t >= sessionEndsAt) {
      return finish({ code: LIVE_CLOSE.SESSION_LIMIT, errorCode: 'SESSION_LIMIT', status: 'SUCCEEDED', reason: 'max_duration', graceful: true });
    }
    if (t >= authExp + limits.reauthGraceMs) {
      return finish({ code: LIVE_CLOSE.TOKEN_EXPIRED, errorCode: 'TOKEN_EXPIRED', status: 'CANCELLED', reason: 'token_expired', graceful: false });
    }
    if (t >= authExp - limits.reauthWarnMs && warnedFor !== authExp) {
      warnedFor = authExp;
      sendJson({ type: 'auth_expiring', expires_at: new Date(authExp).toISOString(), grace_ms: limits.reauthGraceMs });
    }
    if (t - lastActivity >= limits.idleTimeoutMs) {
      // A negotiated action may need time without audio. Only its original
      // bounded window counts; duplicates and ping frames do not renew it.
      for (const pending of pendingCalls.values()) if (pending.idleGraceUntil > t) return;
      return finish({ code: LIVE_CLOSE.IDLE_TIMEOUT, errorCode: 'IDLE_TIMEOUT', status: 'CANCELLED', reason: 'idle_timeout', graceful: false });
    }
  }

  function heartbeat() {
    if (closed) return;
    if (!alive) {
      // No pong since the last ping: the peer is gone without a close frame.
      finish({ code: LIVE_CLOSE.NORMAL, status: 'CANCELLED', reason: 'heartbeat_lost', graceful: false, socketGone: true });
      try { socket.terminate(); } catch { /* gone */ }
      return;
    }
    alive = false;
    try { socket.ping(); } catch { /* handled by close */ }
  }

  async function checkAuthorization() {
    if (closed || authChecking) return;
    authChecking = true;
    try {
      const allowed = await within(deps.checkAuthorization({
        accountEmail: handle.accountEmail, installationId: handle.installationId, product: handle.product,
      }), Math.min(limits.revocationCheckMs, AUTH_CHECK_TIMEOUT_MS), AUTH_CHECK_TIMED_OUT);
      if (closed) return;
      if (allowed === AUTH_CHECK_TIMED_OUT) throw new Error('Live authorization check timed out');
      authFailures = 0;
      if (allowed !== true) {
        finish({ code: LIVE_CLOSE.REVOKED, errorCode: 'SESSION_REVOKED', status: 'CANCELLED', reason: 'revoked', graceful: false });
      }
    } catch {
      // Fail closed if authorization cannot be checked repeatedly.
      authFailures += 1;
      if (authFailures >= MAX_AUTH_FAILURES) {
        finish({ code: LIVE_CLOSE.UNAVAILABLE, errorCode: 'GATEWAY_UNAVAILABLE', status: 'CANCELLED', reason: 'auth_unavailable', graceful: false });
      }
    } finally {
      authChecking = false;
    }
  }

  async function reauthorize(token) {
    if (closed || reauthorizing) return;
    reauthorizing = true;
    try {
      let result;
      try { result = await within(deps.validateAccessToken(token), AUTH_CHECK_TIMEOUT_MS, AUTH_CHECK_TIMED_OUT); }
      catch { result = AUTH_CHECK_TIMED_OUT; }
      if (closed) return;
      if (result === AUTH_CHECK_TIMED_OUT) return violation(LIVE_CLOSE.UNAVAILABLE, 'GATEWAY_UNAVAILABLE', 'reauth_unavailable');
      if (!result?.valid) return violation(LIVE_CLOSE.TOKEN_EXPIRED, 'TOKEN_EXPIRED', 'reauth_invalid');
      if (result.email?.toLowerCase() !== handle.accountEmail || result.installationId !== handle.installationId ||
          result.product !== handle.product) {
        return violation(LIVE_CLOSE.FORBIDDEN, 'FORBIDDEN', 'reauth_binding_mismatch');
      }
      if (!(result.expiresAt > authExp)) return violation(LIVE_CLOSE.TOKEN_EXPIRED, 'TOKEN_EXPIRED', 'reauth_not_newer');
      authExp = result.expiresAt;
      sendJson({ type: 'auth_extended', expires_at: new Date(authExp).toISOString() });
    } finally {
      reauthorizing = false;
    }
  }

  async function checkpoint() {
    if (closed || checkpointing) return;
    const usage = buildUsage({ inBytes, outBytes, provider: providerUsage });
    const key = usage ? JSON.stringify(usage) : '';
    if (!pendingCheckpoint && (!usage || key === lastCheckpointKey)) return;
    checkpointing = true;
    try {
      if (!pendingCheckpoint) {
        const sequence = checkpointSeq + 1;
        // Pin both the counters and their time until the sequence is confirmed.
        pendingCheckpoint = { sequence, key, usage, occurredAt: new Date(now()), promise: null };
      }
      const pending = pendingCheckpoint;
      pending.promise ??= Promise.resolve().then(() =>
        durability.checkpoint(handle, pending.sequence, pending.usage, pending.occurredAt));
      const result = await within(pending.promise, Math.min(limits.checkpointIntervalMs, CHECKPOINT_TIMEOUT_MS), CHECKPOINT_TIMED_OUT);
      if (closed) return;
      if (result === CHECKPOINT_TIMED_OUT) {
        checkpointFailures += 1;
        if (checkpointFailures >= MAX_CHECKPOINT_FAILURES) {
          finish({ code: LIVE_CLOSE.UNAVAILABLE, errorCode: 'GATEWAY_UNAVAILABLE', status: 'CANCELLED', reason: 'accounting_unavailable', graceful: false });
        }
        return;
      }
      pendingCheckpoint = null;
      checkpointSeq = pending.sequence;
      lastCheckpointKey = pending.key;
      checkpointFailures = 0;
      sendJson({ type: 'usage_checkpoint', sequence: pending.sequence, usage: publicUsage(pending.usage) });
    } catch (error) {
      if (pendingCheckpoint) pendingCheckpoint.promise = null;
      if (closed) return;
      checkpointFailures += 1;
      // Never acknowledge a conflicting snapshot. Other failed writes can
      // retry only the same sequence and frozen payload.
      if (error?.code === 'LIVE_CHECKPOINT_CONFLICT' || checkpointFailures >= MAX_CHECKPOINT_FAILURES) {
        finish({ code: LIVE_CLOSE.UNAVAILABLE, errorCode: 'GATEWAY_UNAVAILABLE', status: 'CANCELLED', reason: 'accounting_unavailable', graceful: false });
      }
    } finally {
      checkpointing = false;
    }
  }

  return {
    sessionId: handle.sessionId,
    owner: { accountEmail: handle.accountEmail, installationId: handle.installationId, product: handle.product },
    done,
    /** Tells the client a drain is coming without ending the session. */
    notifyDraining() { if (phase === 'open') sendJson({ type: 'warning', code: 'DRAINING' }); },
    /** Graceful server-initiated end. */
    drain() {
      return finish({ code: LIVE_CLOSE.GOING_AWAY, errorCode: 'DRAINING', status: 'CANCELLED', reason: 'drained', graceful: true });
    },
    /** Graceful owner-initiated termination (DELETE /v1/ai/live/sessions/:id). */
    cancel() {
      return finish({ code: LIVE_CLOSE.NORMAL, status: 'CANCELLED', reason: 'client_cancelled', graceful: true });
    },
  };
}
