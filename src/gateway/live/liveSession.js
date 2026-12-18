import { LIVE_CLOSE, LIVE_ERRORS } from './liveConstants.js';
import { config } from '../../config.js';
import { liveStageShadow } from '../liveStageShadow.js';
import { dictationLimitSample, dictationLimitShadow } from '../dictationLimitShadow.js';
import { assertUpstreamLive } from './liveUpstream.js';
import { buildUsage, parseClientControlFrame, providerUsageFrom, toClientFrame } from './liveFrames.js';
import { RELAY_AUDIO_USAGE_SOURCE } from '../../db/gatewayUsageEvents.js';

const OPEN = 1;
const MAX_PENDING_CALLS = 64;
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
// Transcript cleanup inside the session. The cleanup starts when the final transcript is complete, using
// the same signals the client uses (turn complete, or a quiet period), and never blocks the relay.
const CLEANUP_QUIET_MS = 400;
const CLEANUP_MAX_MS = 8000;
const MAX_CLEANED_CHARS = 32_768;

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
    audio_source: RELAY_AUDIO_USAGE_SOURCE,
    audio_input_bytes: usage.audioInputBytes,
    audio_output_bytes: usage.audioOutputBytes,
    audio_input_duration_ms: usage.audioInputDurationMs,
    audio_output_duration_ms: usage.audioOutputDurationMs,
  };
}

const FINALIZATION_RETRY_BUDGET_MS = 750;

async function finalizeWithRetry(durability, handle, outcome) {
  try {
    return await durability.finalize(handle, outcome);
  } catch (error) {
    if (error?.retryable === false || error instanceof TypeError) throw error;
    // Retry persistence, never the provider. Do not extend socket close/shutdown
    // indefinitely if a storage operation stalls during this additional attempt.
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => durability.finalize(handle, outcome)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Live finalization retry deadline exceeded')), FINALIZATION_RETRY_BUDGET_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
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
  let connectPromise = null;
  const connectController = new AbortController();
  let windowStart = now();
  let windowFrames = 0;
  let windowBytes = 0;
  let pendingInbound = 0;
  let inbound = Promise.resolve();
  const pendingCalls = new Map();
  // A provider cancellation can cross an already-sent desktop result in flight.
  // Keep only recent IDs and names, never tool arguments or results.
  const cancelledCalls = new Map();
  const refusedToolCalls = new Set();
  let providerGoAwaySent = false;
  let cleanupSpec = null;
  let cleanupState = 'idle'; // idle, running, done
  let cleanupQuiet = null;
  let cleanupController;
  let interimPending = false;
  let finals = '';
  const queue = [];
  let queuedBytes = 0;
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

  async function waitBelowHighWater() {
    const deadline = Date.now() + limits.slowConsumerMs;
    while (socket.bufferedAmount > limits.highWaterBytes) {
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
        queuedBytes -= item.size;
        if (!await waitBelowHighWater() || (closed && !flushing) || !await rawSend(item.data, item.binary)) {
          if (!closed) finish({ code: LIVE_CLOSE.SLOW_CONSUMER, errorCode: 'SLOW_CONSUMER', status: 'CANCELLED', reason: 'slow_consumer', graceful: false });
          return;
        }
      }
      sent = queue.length === 0;
    } finally {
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
    void pump();
    return true;
  }

  const sendJson = frame => enqueue(JSON.stringify(frame));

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
      log('live_finish_failed', { session_id: handle.sessionId, error: error?.message });
      return { status: 'UNRESOLVED', reason: 'finalize_failed' };
    }).then(result => { resolveDone(result); return result; });
    return finishResult;
  }

  async function doFinish({ code, errorCode, status, reason, graceful, socketGone = false }) {
    for (const timer of timers) clearInterval(timer);
    clearTimeout(cleanupQuiet);
    cleanupController?.abort();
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
      const usage = buildUsage({ inBytes, outBytes, provider: providerUsage });
      const terminal = await finalizeWithRetry(durability, handle, {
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

  function withinRate(size) {
    const t = now();
    if (t - windowStart >= 1000) { windowStart = t; windowFrames = 0; windowBytes = 0; }
    windowFrames += 1;
    windowBytes += size;
    return windowFrames <= limits.maxFramesPerSecond && windowBytes <= limits.maxBytesPerSecond;
  }

  socket.on('message', (data, isBinary) => {
    if (closed) return;
    const buffer = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
    // Oversize is reported as such before the rate limit is considered.
    if (buffer.length > (isBinary ? limits.maxAudioFrameBytes : limits.maxMessageBytes)) {
      return violation(LIVE_CLOSE.TOO_BIG, 'FRAME_TOO_LARGE', 'frame_too_large');
    }
    if (!withinRate(buffer.length)) return violation(LIVE_CLOSE.RATE_LIMITED, 'RATE_LIMITED', 'rate_limited');
    if (pendingInbound >= limits.maxQueueFrames) return violation(LIVE_CLOSE.RATE_LIMITED, 'RATE_LIMITED', 'inbound_backlog');
    pendingInbound += 1;
    inbound = inbound.then(() => (isBinary ? onAudio(buffer) : onControl(buffer.toString('utf8'))))
      .catch(() => finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'upstream_send_failed', graceful: false }))
      .finally(() => { pendingInbound -= 1; });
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
    await sendUpstream({ type: 'audio', data: buffer });
  }

  async function sendUpstream(frame) {
    const sent = await within(upstream.sendFrame(frame).then(() => true), limits.slowConsumerMs, false);
    if (!sent && !closed) finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'upstream_send_timeout', graceful: false });
    if (sent && !closed && phase === 'open' && frame.type !== 'audio_end') lastActivity = now();
  }

  async function onControl(text) {
    if (closed) return;
    const parsed = parseClientControlFrame(text, limits);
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
        return reauthorize(frame.access_token);
      case 'tool_result': {
        if (cancelledCalls.get(frame.call_id) === frame.name) return;
        const name = pendingCalls.get(frame.call_id);
        if (name === undefined || name !== frame.name) return violation(LIVE_CLOSE.INVALID_FRAME, 'INVALID_FRAME', 'unknown_tool_call');
        if (!toolNames.has(name)) return violation(LIVE_CLOSE.INVALID_FRAME, 'TOOL_NOT_ALLOWED', 'tool_not_allowed');
        pendingCalls.delete(frame.call_id);
        return sendUpstream(frame);
      }
      case 'audio_end':
        if (frame.cleanup && deps.cleanup?.supports(handle)) { cleanupSpec = frame.cleanup; armCleanupQuiet(); }
        return sendUpstream({ type: 'audio_end' });
      case 'video':
      case 'text':
        return sendUpstream(frame);
      default:
        return violation(LIVE_CLOSE.INVALID_FRAME, 'INVALID_FRAME', 'invalid_frame');
    }
  }

  // ---- upstream ------------------------------------------------------------

  async function connect() {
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
    startTimers();
    sendJson({
      type: 'ready',
      session_id: handle.sessionId,
      expires_at: new Date(sessionEndsAt).toISOString(),
      auth_expires_at: new Date(authExp).toISOString(),
      features: deps.cleanup?.supports(handle) ? ['cleanup'] : [],
      limits: {
        max_audio_frame_bytes: limits.maxAudioFrameBytes,
        max_message_bytes: limits.maxMessageBytes,
        max_frames_per_second: limits.maxFramesPerSecond,
        max_bytes_per_second: limits.maxBytesPerSecond,
        heartbeat_ms: limits.heartbeatMs,
        idle_timeout_ms: limits.idleTimeoutMs,
      },
    });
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
    const out = toClientFrame(frame, { maxMessageBytes: limits.maxMessageBytes, toolNames });
    if (!out) return log('live_upstream_frame_dropped', { session_id: handle.sessionId, type: typeof frame?.type === 'string' ? frame.type : 'unknown' });
    if (out.denied) return sendJson({ type: 'warning', code: out.denied });
    if (out.binary) {
      outBytes += out.binary.length;
      if (enqueue(out.binary, true) && phase === 'open' && out.binary.length % 2 === 0) lastActivity = now();
      return;
    }
    trackCleanup(out.json);
    if (out.json.type === 'tool_call') {
      const { call_id, name } = out.json;
      // Do not overwrite an active call or send more than one refusal for an ID.
      if (pendingCalls.has(call_id) || cancelledCalls.has(call_id) || refusedToolCalls.has(call_id)) return;
      if (pendingCalls.size >= MAX_PENDING_CALLS) {
        if (refusedToolCalls.size >= MAX_TOOL_REFUSALS) {
          return finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'tool_capacity_exceeded', graceful: false });
        }
        refusedToolCalls.add(call_id);
        if (refusedToolCalls.size === 1) sendJson({ type: 'warning', code: 'TOOL_BUSY' });
        if (closed) return;
        // The provider, not the client, owns this refused call. Send no arguments or tool output.
        void sendUpstream({ type: 'tool_result', call_id, name, response: { error: 'Live tool capacity is busy. This request was not run.' } })
          .catch(() => { if (!closed) finish({ code: LIVE_CLOSE.UPSTREAM_FAILED, errorCode: 'UPSTREAM_FAILED', status: 'FAILED', reason: 'tool_refusal_send_failed', graceful: false }); });
        return;
      }
      pendingCalls.set(call_id, name);
    }
    if (out.json.type === 'tool_cancel') {
      for (const id of out.json.call_ids) {
        if (!pendingCalls.has(id)) continue;
        cancelledCalls.set(id, pendingCalls.get(id));
        pendingCalls.delete(id);
        if (cancelledCalls.size > MAX_PENDING_CALLS) cancelledCalls.delete(cancelledCalls.keys().next().value);
      }
    }
    const active = out.json.type === 'tool_call' ||
      ((out.json.type === 'text' || out.json.type === 'transcript') && out.json.text.trim().length > 0);
    if (enqueue(JSON.stringify(out.json)) && phase === 'open' && active) lastActivity = now();
  }

  // ---- transcript cleanup ---------------------------------------------------

  function armCleanupQuiet() {
    clearTimeout(cleanupQuiet);
    if (!finals.trim() || interimPending || cleanupState !== 'idle') return;
    cleanupQuiet = setTimeout(startCleanup, CLEANUP_QUIET_MS);
    cleanupQuiet.unref?.();
  }

  function trackCleanup(frame) {
    if (!deps.cleanup || cleanupState === 'done') return;
    if (frame?.type === 'transcript' && frame.role === 'input' && typeof frame.text === 'string') {
      if (frame.final === true) {
        finals = finals && frame.text.startsWith(finals) ? frame.text : finals + frame.text;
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
    const run = Promise.resolve().then(() => !signal.aborted && deps.cleanup.run({ handle, system: cleanupSpec.system, transcript, signal }));
    const cancelled = new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
    const timeout = setTimeout(() => cleanupController.abort(), CLEANUP_MAX_MS);
    Promise.race([run, cancelled])
      .catch(() => null)
      .then(result => {
        clearTimeout(timeout);
        cleanupState = 'done';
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
    let result;
    try { result = await deps.validateAccessToken(token); } catch { result = { valid: false }; }
    if (closed) return;
    if (!result?.valid) return violation(LIVE_CLOSE.TOKEN_EXPIRED, 'TOKEN_EXPIRED', 'reauth_invalid');
    if (result.email?.toLowerCase() !== handle.accountEmail || result.installationId !== handle.installationId ||
        result.product !== handle.product) {
      return violation(LIVE_CLOSE.FORBIDDEN, 'FORBIDDEN', 'reauth_binding_mismatch');
    }
    if (!(result.expiresAt > authExp)) return violation(LIVE_CLOSE.TOKEN_EXPIRED, 'TOKEN_EXPIRED', 'reauth_not_newer');
    authExp = result.expiresAt;
    sendJson({ type: 'auth_extended', expires_at: new Date(authExp).toISOString() });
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
        // Keep this exact snapshot during a slow write. Never race two Mongo writes for the same sequence.
        const promise = Promise.resolve().then(() => durability.checkpoint(handle, sequence, usage));
        pendingCheckpoint = { sequence, key, usage, promise };
      }
      const pending = pendingCheckpoint;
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
    } catch {
      pendingCheckpoint = null;
      if (closed) return;
      checkpointFailures += 1;
      // Without durable accounting the session must not keep running.
      if (checkpointFailures >= MAX_CHECKPOINT_FAILURES) {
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
