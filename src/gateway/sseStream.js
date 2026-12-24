import { createHash } from 'node:crypto';
import { waitForStreamDrain } from '../routes/streamCancellation.js';

const POSITIVE_LIMITS = ['maxEvents', 'maxEventBytes', 'maxStreamBytes', 'drainTimeoutMs'];

function limitError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * One SSE response with ordered event ids and explicit event, byte and drain
 * limits. Only one frame is ever pending: each write waits for the socket to
 * drain (with a timeout), so a slow reader stops the provider read loop.
 * Headers are sent by start(), so earlier failures can still be plain JSON.
 */
export function createSseStream({ reply, signal, limits, modelAlias, onStarted = () => {},recoveryProofEnabled=false }) {
  for (const name of POSITIVE_LIMITS) {
    if (!Number.isSafeInteger(limits?.[name]) || limits[name] < 1) {
      throw new TypeError(`${name} must be a positive safe integer`);
    }
  }
  if (limits.maxEvents < 3) throw new TypeError('maxEvents must leave room for started and terminal events');
  const res = reply.raw;
  let lastId = 0;
  let bytes = 0;
  let started = false;
  let requestId = null;
  let providerModel = null;
  let broken = false;
  const recoveryHash=createHash('sha256');let recoveryBytes=0,recoveryText=false,recoveryTool=false;

  function isOpen() {
    return !res.destroyed && !res.writableEnded && !signal.aborted;
  }

  async function emit(type, data, terminal) {
    if (!isOpen()) throw signal.reason ?? limitError('CLIENT_DISCONNECTED', 'Client disconnected');
    const id = lastId + 1;
    const body = JSON.stringify({ event_id: id, request_id: requestId, ...data });
    const frame = `id: ${id}\nevent: ${type}\ndata: ${body}\n\n`;
    const size = Buffer.byteLength(frame);
    // The last event slot is reserved for the terminal event.
    const reserved = terminal ? 0 : 1;
    if (size > limits.maxEventBytes || id > limits.maxEvents - reserved ||
        (!terminal && bytes + size > limits.maxStreamBytes)) {
      throw limitError('STREAM_LIMIT', 'Stream limit exceeded');
    }
    lastId = id;
    bytes += size;
    if(recoveryProofEnabled){
      if(type==='tool_call')recoveryTool=true;
      if(type==='delta'){recoveryText=true;recoveryBytes+=Buffer.byteLength(data.text,'utf8');recoveryHash.update(JSON.stringify([requestId,id,data.text])+'\n');}
    }
    if (res.write(frame)) return;
    try {
      await waitForStreamDrain(res, signal, limits.drainTimeoutMs);
    } catch (error) {
      broken = true;
      throw error;
    }
  }

  return {
    get started() { return started; },
    get providerModel() { return providerModel; },
    get lastEventId() { return lastId; },
    recoveryProof(){return recoveryProofEnabled&&started&&recoveryText&&!recoveryTool&&!broken&&lastId>=2&&lastId<=4096&&recoveryBytes>0&&recoveryBytes<=1024*1024?
      {version:1,kind:'text',digest:recoveryHash.copy().digest('hex'),event_count:lastId,byte_count:recoveryBytes}:null;},
    isOpen,

    async start(id, model) {
      if (started) return;
      if (!isOpen()) throw signal.reason ?? limitError('CLIENT_DISCONNECTED', 'Client disconnected');
      requestId = id;
      providerModel = model;
      started = true;
      try { onStarted(); } catch { /* Observability cannot alter the stream. */ }
      reply.hijack();
      res.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        ...reply.getHeaders(),
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Request-Id': id,
      });
      await emit('started', { model_used: model, provider_model: model,
        ...(modelAlias && { model_alias: modelAlias }) }, false);
    },

    delta(text) {
      return emit('delta', { text }, false);
    },

    /** One structured tool call: { id, name, args, thoughtSignature? }. The stream then ends normally. */
    toolCall({ id, name, args, thoughtSignature }) {
      return emit('tool_call', { id, name, args, ...(thoughtSignature && { thought_signature: thoughtSignature }) }, false);
    },

    /** Writes the terminal event and closes. A slow or gone client is destroyed. */
    async finish(type, data) {
      if (!started) return;
      try {
        if (broken) throw new Error('Stream is not writable');
        if (isOpen()) await emit(type, data, true);
      } catch {
        res.destroy();
        return;
      }
      if (!res.destroyed && !res.writableEnded) res.end();
    },

    destroy() {
      if (started && !res.destroyed) res.destroy();
    },
  };
}
