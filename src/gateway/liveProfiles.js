import { GATEWAY_POLICY_VERSION } from './capabilityPolicy.js';
import { normalizeLiveLimits } from './live/liveConstants.js';

/**
 * Live profiles per product. Values are chosen by engineering and listed in
 * docs/gateway-plan/15-approved-policy-table.md ("Live limits"). They are
 * merged with the HTTP profiles by gatewayLiveWiring, so capabilityPolicy.js
 * stays unchanged.
 */
const KIB = 1024;
const MIB = 1024 * KIB;
const QUOTA_WINDOW_SECONDS = 3600;
const LEASE_MARGIN_SECONDS = 10;

// Server alias -> provider model ID. Clients only send the alias.
const LIVE_MODELS = { live_stt: 'gemini-3.5-transcribe-live', live_voice: 'gemini-3.8-live' };

const REPORT_QUESTION = Object.freeze({
  name: 'report_question',
  description: 'Report a complete interviewer question or coding request. Returns the actual prepared answer, not merely a receipt.',
  behavior: 'NON_BLOCKING',
  parameters: { type: 'OBJECT', properties: { question: { type: 'STRING' } }, required: ['question'] },
});

const INTERVIEW_INSTRUCTION = 'You transcribe and route the current interview conversation. Report every complete interviewer ' +
  'question or request addressed to the candidate exactly once using report_question. Transcribe faithfully. ' +
  'Do not produce spoken interview answers; keep any audio output minimal.';

const COMMON_LIMITS = {
  ticketTtlMs: 30_000, maxAudioFrameBytes: 32 * KIB, maxMessageBytes: 256 * KIB, maxFramesPerSecond: 50,
  maxQueueFrames: 256, maxQueueBytes: 2 * MIB, highWaterBytes: 512 * KIB, slowConsumerMs: 10_000,
  heartbeatMs: 15_000, helloTimeoutMs: 5000, revocationCheckMs: 30_000, reauthWarnMs: 60_000, reauthGraceMs: 10_000,
  checkpointIntervalMs: 30_000, upstreamCloseTimeoutMs: 5000,
};

const CLASSES = {
  // Push-to-talk speech to text. Audio in, text out, no tools.
  transcribe: {
    model: 'live_stt',
    tools: [],
    limits: {
      ...COMMON_LIMITS, maxSessionMs: 5 * 60_000, idleTimeoutMs: 30_000,
      maxBytesPerSecond: 256 * KIB, maxInputBytesTotal: 12 * MIB,
    },
    reservation: { requests: 60, tokens: 600_000, concurrent: 2, estimatedTokens: 15_000 },
    config: { responseModalities: ['TEXT'], inputTranscription: true, outputTranscription: false, toolDeclarations: [] },
  },
  // Interview assistant. Audio and video in, routing tool calls out.
  interview: {
    model: 'live_voice',
    tools: ['report_question'],
    limits: {
      ...COMMON_LIMITS, maxSessionMs: 15 * 60_000, idleTimeoutMs: 60_000,
      maxBytesPerSecond: 512 * KIB, maxInputBytesTotal: 32 * MIB,
    },
    // Interview text requests count in the same hourly totals, so a reconnect must still fit after a busy hour.
    reservation: { requests: 600, tokens: 2_000_000, concurrent: 4, estimatedTokens: 45_000 },
    config: {
      responseModalities: ['AUDIO'], inputTranscription: true, outputTranscription: true,
      systemInstruction: INTERVIEW_INSTRUCTION, toolDeclarations: [REPORT_QUESTION],
      realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 600, prefixPaddingMs: 200 } },
    },
  },
  // Review-only native audio conversation. Never inherits web or Interview
  // access; capacity is deliberately lower than the existing web profile.
  coatcard_voice: {
    model: 'live_voice',
    tools: [],
    limits: {
      ...COMMON_LIMITS, maxSessionMs: 5 * 60_000, idleTimeoutMs: 30_000,
      maxBytesPerSecond: 128 * KIB, maxInputBytesTotal: 12 * MIB,
    },
    reservation: { requests: 12, tokens: 180_000, concurrent: 1, estimatedTokens: 15_000 },
    config: {
      responseModalities: ['AUDIO'], inputTranscription: true, outputTranscription: true,
      toolDeclarations: [],
      realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 1000, prefixPaddingMs: 200 } },
    },
  },
  // AiMagic web chat — full-duplex voice conversation with Gemini Live
  web_voice: {
    model: 'live_voice',
    tools: [],
    limits: {
      ...COMMON_LIMITS, maxSessionMs: 10 * 60_000, idleTimeoutMs: 60_000,
      maxBytesPerSecond: 512 * KIB, maxInputBytesTotal: 32 * MIB,
    },
    reservation: { requests: 30, tokens: 600_000, concurrent: 2, estimatedTokens: 30_000 },
    config: {
      responseModalities: ['AUDIO'], inputTranscription: true, outputTranscription: true,
      realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 1000, prefixPaddingMs: 200 } },
    },
  },
};

function liveOperation(className) {
  const { model, tools, limits, reservation, config } = structuredClone(CLASSES[className]);
  const { estimatedTokens, ...quota } = reservation;
  const leaseMs = limits.maxSessionMs + limits.ticketTtlMs + limits.upstreamCloseTimeoutMs + 30_000;
  return {
    version: GATEWAY_POLICY_VERSION,
    kind: 'live',
    models: [model],
    providerModels: { [model]: LIVE_MODELS[model] },
    tools,
    limits: quota,
    estimatedTokens,
    quotaTtlSeconds: QUOTA_WINDOW_SECONDS,
    leaseTtlSeconds: Math.ceil(leaseMs / 1000) + LEASE_MARGIN_SECONDS,
    live: { limits: normalizeLiveLimits(limits), config },
  };
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

export const LIVE_CAPABILITY_PROFILES = deepFreeze({
  web: { web_live: liveOperation('web_voice') },
  flow: { flow_live: liveOperation('transcribe') },
  interview: { interview_live: liveOperation('interview') },
  dictation: { dictation_live: liveOperation('transcribe') },
});

// Deliberately absent from every production profile table. Native installation
// registration is an identity binding, not a Coatcard Live entitlement.
const COATCARD_LIVE_FIXTURE = deepFreeze({ coatcard_live: liveOperation('coatcard_voice') });

/** Isolated fixture for policy tests; do not pass its result to server wiring. */
export async function coatcardLivePolicyFixture({
  enabled = false, checkEntitlement, user, input,
} = {}) {
  if (enabled !== true || typeof checkEntitlement !== 'function' ||
      user?.sessionVersion !== 'v2' || user.product !== 'coatcard' ||
      !user.email || !user.installationId || input?.operation !== 'coatcard_live' ||
      input.model !== 'live_voice' || !Array.isArray(input.tools) || input.tools.length !== 0) {
    return null;
  }
  try {
    if (await checkEntitlement({
      accountEmail: user.email, installationId: user.installationId, product: 'coatcard',
    }) !== true) return null;
  } catch {
    return null;
  }
  return COATCARD_LIVE_FIXTURE.coatcard_live;
}

export function pilotLiveProfiles(enabled) {
  return enabled === true ? { ...LIVE_CAPABILITY_PROFILES, coatcard: COATCARD_LIVE_FIXTURE } : LIVE_CAPABILITY_PROFILES;
}

/** HTTP profiles plus Live profiles. A name used by both tables is a bug. */
export function mergeLiveProfiles(base, live = LIVE_CAPABILITY_PROFILES) {
  const merged = {};
  for (const product of new Set([...Object.keys(base), ...Object.keys(live)])) {
    merged[product] = { ...base[product], ...live[product] };
    for (const name of Object.keys(live[product] ?? {})) {
      if (base[product]?.[name]) throw new Error(`Live profile ${product}/${name} collides with an HTTP profile`);
    }
  }
  return Object.freeze(merged);
}
