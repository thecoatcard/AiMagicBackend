import { waitForStreamDrain } from '../routes/streamCancellation.js';
import { chatChunk, chatUsage, tokenUsageStatus } from './translate.js';

const POSITIVE_LIMITS = ['maxEvents', 'maxEventBytes', 'maxStreamBytes', 'drainTimeoutMs'];
const DONE = 'data: [DONE]\n\n';

function streamError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** OpenAI SSE framing with the gateway's per-event, stream and drain bounds. */
export function createOpenAiSseStream({ reply, signal, limits, model, created, includeUsage = false, beforeStart }) {
  for (const name of POSITIVE_LIMITS) {
    if (!Number.isSafeInteger(limits?.[name]) || limits[name] < 1) {
      throw new TypeError(name + ' must be a positive safe integer');
    }
  }
  const terminalEvents = includeUsage ? 3 : 2;
  if (limits.maxEvents < terminalEvents + 2) throw new TypeError('maxEvents must leave room for terminal frames');

  const res = reply.raw;
  const startController = new AbortController();
  let lastEventId = 0;
  let bytes = 0;
  let id;
  let started = false;
  let finishing = false;
  let broken = false;

  const isOpen = () => !res.destroyed && !res.writableEnded && !signal.aborted;

  async function emit(frame, terminal = false) {
    if (!isOpen()) throw signal.reason ?? streamError('CLIENT_DISCONNECTED', 'Client disconnected');
    const size = Buffer.byteLength(frame);
    const nextId = lastEventId + 1;
    // As with gateway SSE, the bound on ordinary bytes leaves room for bounded terminal frames.
    const maxEventId = terminal ? limits.maxEvents : limits.maxEvents - terminalEvents;
    if (size > limits.maxEventBytes || nextId > maxEventId || (!terminal && bytes + size > limits.maxStreamBytes)) {
      throw streamError('STREAM_LIMIT', 'Stream limit exceeded');
    }
    lastEventId = nextId;
    bytes += size;
    if (res.write(frame)) return;
    try {
      await waitForStreamDrain(res, signal, limits.drainTimeoutMs);
    } catch (error) {
      broken = true;
      throw error;
    }
  }

  const send = (data, terminal) => emit('data: ' + JSON.stringify(data) + '\n\n', terminal);
  const chunk = (delta, finishReason) => chatChunk({ id, created, model, delta, finishReason });

  return {
    get started() { return started; },
    get lastEventId() { return lastEventId; },
    isOpen,

    async start(requestId) {
      if (started) return;
      if (finishing) throw streamError('STREAM_CLOSED', 'Stream is closed');
      const startSignal = AbortSignal.any([signal, startController.signal]);
      await beforeStart?.(startSignal);
      startSignal.throwIfAborted();
      if (res.headersSent || !isOpen()) throw streamError('STREAM_CLOSED', 'Stream is closed');
      id = 'chatcmpl-' + requestId;
      started = true;
      reply.hijack();
      res.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        ...reply.getHeaders(),
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Request-Id': requestId,
      });
      await send(chunk({ role: 'assistant', content: '' }));
    },

    async delta(text) {
      if (!started || finishing) throw streamError('STREAM_CLOSED', 'Stream is closed');
      return send(chunk({ content: text }));
    },

    async finish(type, data) {
      if (!started || finishing) return;
      finishing = true;
      try {
        if (broken) throw new Error('Stream is not writable');
        if (!isOpen()) return;
        if (type === 'completed') {
          await send(chunk({}, data?.finishReason === 'MAX_TOKENS' ? 'length' : 'stop'), true);
          if (includeUsage) await send({
            ...chunk(), choices: [], usage: chatUsage(data?.usage), ...tokenUsageStatus(data?.usage),
          }, true);
        } else {
          const { message, type, code = null, param = null } = data;
          await send({ error: { message, type, code, param } }, true);
        }
        await emit(DONE, true);
        res.end();
      } catch {
        res.destroy();
      }
    },

    destroy() {
      finishing = true;
      startController.abort();
      if (started && !res.destroyed) res.destroy();
    },
  };
}
