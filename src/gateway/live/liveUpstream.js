/**
 * UpstreamLive: the only way the relay talks to a provider session. A real
 * implementation (Gemini Live) is a later task and must live behind this shape.
 *
 *   connect({ signal })  -> Promise<void>   opens the provider session; rejects on failure
 *   sendFrame(frame)     -> Promise<void>   frame is one of:
 *                             { type: 'audio', data: Buffer }
 *                             { type: 'audio_end' }
 *                             { type: 'video', mime, data }          (base64 image)
 *                             { type: 'text', text, image? }
 *                             { type: 'tool_result', call_id, name, response }
 *   onFrame(handler)                        handler receives normalized frames:
 *                             { type: 'audio', data: Buffer }
 *                             { type: 'transcript', role, text, final }
 *                             { type: 'text', text }
 *                             { type: 'tool_call', call_id, name, args }
 *                             { type: 'tool_cancel', call_ids }
 *                             { type: 'turn_complete' } | { type: 'interrupted' }
 *                             { type: 'usage', counters: { inputTokens, ... } }
 *                             { type: 'end', clean: boolean }  the provider session ended
 *   close()              -> Promise<void>   graceful close; resolves when upstream work stopped
 *   abort()                                 immediate teardown, no waiting
 *
 * Adapters never expose credentials, URLs or raw provider messages: the relay
 * only forwards the normalized fields above.
 */
const METHODS = ['connect', 'sendFrame', 'onFrame', 'close', 'abort'];

export function assertUpstreamLive(upstream) {
  for (const name of METHODS) {
    if (typeof upstream?.[name] !== 'function') throw new TypeError(`UpstreamLive.${name} is required`);
  }
  return upstream;
}
