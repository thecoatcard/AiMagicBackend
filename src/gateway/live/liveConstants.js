export const LIVE_SUBPROTOCOL = 'aimagic-live.v1';
export const LIVE_TICKET_PREFIX = 'ticket.';
export const LIVE_CONNECT_PATH = '/v1/ai/live/connect';
// Technical ceiling for any single WebSocket message, enforced by the ws library.
export const LIVE_HARD_MAX_PAYLOAD_BYTES = 1024 * 1024;

// WebSocket close codes. 4000-4999 is the application range.
export const LIVE_CLOSE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  TOO_BIG: 1009,
  INVALID_FRAME: 4400,
  TOKEN_EXPIRED: 4401,
  FORBIDDEN: 4403,
  IDLE_TIMEOUT: 4408,
  SESSION_LIMIT: 4409,
  REVOKED: 4410,
  RATE_LIMITED: 4429,
  UPSTREAM_FAILED: 4500,
  UNAVAILABLE: 4503,
  SLOW_CONSUMER: 4508,
});

// Stable error codes sent to clients. Messages are fixed text, never provider text.
export const LIVE_ERRORS = Object.freeze({
  INVALID_FRAME: 'Frame is not allowed',
  FRAME_TOO_LARGE: 'Frame is too large',
  RATE_LIMITED: 'Too many frames',
  TOKEN_EXPIRED: 'Access token expired',
  FORBIDDEN: 'Session does not belong to this installation',
  SESSION_REVOKED: 'Session was revoked',
  SESSION_LIMIT: 'Session limit reached',
  IDLE_TIMEOUT: 'Session was idle',
  SLOW_CONSUMER: 'Client is reading too slowly',
  UPSTREAM_FAILED: 'The provider session failed',
  GATEWAY_UNAVAILABLE: 'Gateway temporarily unavailable',
  DRAINING: 'Gateway is draining',
  TOOL_NOT_ALLOWED: 'Tool is not allowed',
});

// Audio formats the relay accounts for: 16-bit mono PCM.
export const AUDIO_IN_BYTES_PER_MS = 32; // 16 kHz
export const LIVE_AUDIO_OUT_SAMPLE_RATE = 24_000;
export const AUDIO_OUT_BYTES_PER_MS = LIVE_AUDIO_OUT_SAMPLE_RATE * 2 / 1000;

const POSITIVE_LIMITS = [
  'maxSessionMs', 'ticketTtlMs', 'maxAudioFrameBytes', 'maxMessageBytes', 'maxFramesPerSecond',
  'maxBytesPerSecond', 'maxInputBytesTotal', 'maxQueueFrames', 'maxQueueBytes', 'highWaterBytes',
  'slowConsumerMs', 'heartbeatMs', 'idleTimeoutMs', 'helloTimeoutMs', 'revocationCheckMs',
  'reauthWarnMs', 'reauthGraceMs', 'checkpointIntervalMs', 'upstreamCloseTimeoutMs',
];

/**
 * Limits come from the owner policy table through prepareLive. Nothing here
 * invents defaults: every field must be a positive safe integer.
 */
export function normalizeLiveLimits(limits) {
  const out = {};
  for (const name of POSITIVE_LIMITS) {
    const value = limits?.[name];
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`limits.${name} must be a positive integer`);
    out[name] = value;
  }
  if (out.maxMessageBytes > LIVE_HARD_MAX_PAYLOAD_BYTES || out.maxAudioFrameBytes > LIVE_HARD_MAX_PAYLOAD_BYTES) {
    throw new TypeError('frame limits exceed the WebSocket payload ceiling');
  }
  return out;
}

// Test and documentation values only. They are NOT used as runtime defaults.
export const PLACEHOLDER_LIVE_LIMITS = Object.freeze({
  maxSessionMs: 10 * 60_000,
  ticketTtlMs: 30_000,
  maxAudioFrameBytes: 64 * 1024,
  maxMessageBytes: 256 * 1024,
  maxFramesPerSecond: 100,
  maxBytesPerSecond: 256 * 1024,
  maxInputBytesTotal: 64 * 1024 * 1024,
  maxQueueFrames: 256,
  maxQueueBytes: 2 * 1024 * 1024,
  highWaterBytes: 512 * 1024,
  slowConsumerMs: 10_000,
  heartbeatMs: 15_000,
  idleTimeoutMs: 60_000,
  helloTimeoutMs: 5_000,
  revocationCheckMs: 30_000,
  reauthWarnMs: 60_000,
  reauthGraceMs: 10_000,
  checkpointIntervalMs: 30_000,
  upstreamCloseTimeoutMs: 5_000,
});
