import { ANDROID_NAVIGATION_PLAN_MAX_INPUT_BYTES, validAndroidNavigationInput } from './androidNavigationPlan.js';
import { ANDROID_NEXT_STEP_MAX_INPUT_BYTES, validAndroidNextStepInput } from './androidNextStep.js';
import { ANDROID_PRODUCT_LIMITS } from './androidAction.js';
import { ANDROID_SCREEN_HELP_MAX_BYTES, validAndroidScreenHelpInput } from './androidScreenHelp.js';
import { ACCOUNT_LIMITS } from '../developer/limits.js';
import { decodedBase64Bytes, TOOL_LIMITS, TOOL_PROFILES } from './requestContract.js';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownValue(object, key) {
  const property = Object.getOwnPropertyDescriptor(object, key);
  if (property && Object.hasOwn(property, 'value')) return property.value;
}

function isName(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function nameSet(list) {
  if (!Array.isArray(list)) return null;
  const names = new Set();
  for (let index = 0; index < list.length; index++) {
    const name = ownValue(list, index);
    if (!isName(name)) return null;
    names.add(name);
  }
  return names;
}

export const GATEWAY_POLICY_VERSION = '2026-12-22.1';

// Server alias -> provider model ID. Clients only ever send the alias.
const MODEL_IDS = { text_fast: 'gemini-3.5-flash-lite', embed_default: 'gemini-embedding-2', tts_default: 'gemini-3.1-flash-tts-preview' };
const TOOL_SEARCH = 'google_search';
const QUOTA_WINDOW_SECONDS = 3600;
const KIB = 1024;
const MIB = 1024 * KIB;

// Request context limits (history, system prompt, inline attachments) per class.
// Zero means the field is not accepted. Sizes are decoded bytes for attachments.
const CONTEXT = {
  stream: {
    maxHistoryTurns: 40, maxHistoryBytes: 256 * KIB, maxSystemBytes: 16 * KIB,
    maxAttachments: 8, maxAttachmentBytes: 6 * MIB, maxTotalAttachmentBytes: 10 * MIB,
  },
  long: {
    maxHistoryTurns: 20, maxHistoryBytes: 128 * KIB, maxSystemBytes: 16 * KIB,
    maxAttachments: 4, maxAttachmentBytes: 4 * MIB, maxTotalAttachmentBytes: 8 * MIB,
  },
  short: {
    maxHistoryTurns: 0, maxHistoryBytes: 0, maxSystemBytes: 8 * KIB,
    maxAttachments: 0, maxAttachmentBytes: 0, maxTotalAttachmentBytes: 0,
  },
};

// Limit classes. See docs/gateway-plan/15-approved-policy-table.md.
// maxProviderMs bounds one upstream call; the Redis lease outlives it by 10s.
const CLASSES = {
  stream: {
    kind: 'stream', model: 'text_fast',
    limits: { requests: 120, tokens: 400_000, concurrent: 2 },
    maxInputBytes: 48 * KIB, maxOutputTokens: 8192, maxProviderMs: 120_000, maxResponseBytes: 512 * KIB,
    context: CONTEXT.stream,
    stream: {
      maxEvents: 4096, maxEventBytes: 16 * KIB, maxStreamBytes: 1024 * KIB, drainTimeoutMs: 15_000,
      maxUpstreamBytes: 4096 * KIB, maxLineBytes: 1024 * KIB,
    },
  },
  long: {
    kind: 'generate', model: 'text_fast',
    limits: { requests: 120, tokens: 300_000, concurrent: 2 },
    maxInputBytes: 48 * KIB, maxOutputTokens: 4096, maxProviderMs: 60_000, maxResponseBytes: 512 * KIB,
    context: CONTEXT.long,
  },
  short: {
    kind: 'generate', model: 'text_fast',
    limits: { requests: 600, tokens: 300_000, concurrent: 4 },
    maxInputBytes: 16 * KIB, maxOutputTokens: 2048, maxProviderMs: 30_000, maxResponseBytes: 256 * KIB,
    context: CONTEXT.short,
  },
  androidControl: {
    kind: 'generate', model: 'text_fast', limits: ANDROID_PRODUCT_LIMITS,
    maxInputBytes: 4096, maxOutputTokens: 512, maxProviderMs: 15_000, maxResponseBytes: 8192,
    context: { maxHistoryTurns: 0, maxHistoryBytes: 0, maxSystemBytes: 0, maxAttachments: 0, maxAttachmentBytes: 0, maxTotalAttachmentBytes: 0 },
  },
  androidNavigationPlan: {
    kind: 'generate', model: 'text_fast', limits: ANDROID_PRODUCT_LIMITS,
    maxInputBytes: ANDROID_NAVIGATION_PLAN_MAX_INPUT_BYTES, maxOutputTokens: 512, maxProviderMs: 15000, maxResponseBytes: 8192,
    context: { maxHistoryTurns: 0, maxHistoryBytes: 0, maxSystemBytes: 0, maxAttachments: 0, maxAttachmentBytes: 0, maxTotalAttachmentBytes: 0 },
  },
  androidNextStep: {
    kind: 'generate', model: 'text_fast', limits: ANDROID_PRODUCT_LIMITS,
    maxInputBytes: ANDROID_NEXT_STEP_MAX_INPUT_BYTES, maxOutputTokens: 256, maxProviderMs: 15000, maxResponseBytes: 2048,
    context: { maxHistoryTurns: 0, maxHistoryBytes: 0, maxSystemBytes: 0, maxAttachments: 0, maxAttachmentBytes: 0, maxTotalAttachmentBytes: 0 },
  },
  androidScreenHelp: {
    kind: 'generate', model: 'text_fast', limits: ANDROID_PRODUCT_LIMITS,
    maxInputBytes: 64, maxOutputTokens: 512, maxProviderMs: 15_000, maxResponseBytes: 8192,
    context: { maxHistoryTurns: 0, maxHistoryBytes: 0, maxSystemBytes: 0,
      maxAttachments: 1, maxAttachmentBytes: ANDROID_SCREEN_HELP_MAX_BYTES, maxTotalAttachmentBytes: ANDROID_SCREEN_HELP_MAX_BYTES },
  },
  embed: {
    kind: 'embed', model: 'embed_default',
    limits: { requests: 120, tokens: 200_000, concurrent: 2 },
    maxInputBytes: 32 * KIB, maxOutputTokens: 1, maxProviderMs: 30_000, maxResponseBytes: 1024 * KIB,
    embed: { dimensions: 768, maxTexts: 32 },
  },
  // Computer-use proposals. One JSON action per call, from a bounded observation and at most one image.
  // History and files are not accepted. Own limits: a control task runs many short calls.
  control: {
    kind: 'generate', model: 'text_fast',
    limits: { requests: 600, tokens: 400_000, concurrent: 2 },
    maxInputBytes: 48 * KIB, maxOutputTokens: 1024, maxProviderMs: 30_000, maxResponseBytes: 64 * KIB,
    context: {
      maxHistoryTurns: 0, maxHistoryBytes: 0, maxSystemBytes: 16 * KIB,
      maxAttachments: 1, maxAttachmentBytes: 2 * MIB, maxTotalAttachmentBytes: 2 * MIB,
    },
  },
  // Read-aloud audio. Text is capped at maxChars, the reply is one WAV clip.
  speak: {
    kind: 'speak', model: 'tts_default',
    limits: { requests: 120, tokens: 400_000, concurrent: 2 },
    maxInputBytes: 4800, maxOutputTokens: 3000, maxProviderMs: 60_000, maxResponseBytes: 8 * MIB,
    speak: { maxChars: 1200 },
  },
};

// Interview keeps a Live session open while it answers and reviews, so it needs more room than one
// chat: the Live lease holds one concurrent slot, an answer and its review take two more, and
// every request adds its full output cap to the hour's token count. The counters are shared by
// every interview operation, so these limits and the interview_live ones in liveProfiles.js move together.
const INTERVIEW_LIMITS = { requests: 600, tokens: 2_000_000, concurrent: 4 };
CLASSES.interviewStream = { ...CLASSES.stream, limits: INTERVIEW_LIMITS };
CLASSES.interviewLong = { ...CLASSES.long, limits: INTERVIEW_LIMITS };

CLASSES.apiStream = { ...CLASSES.stream, limits: ACCOUNT_LIMITS };
// Both aimagic-fast operations expose the same output token cap.
CLASSES.apiLong = { ...CLASSES.long, maxOutputTokens: CLASSES.apiStream.maxOutputTokens, limits: ACCOUNT_LIMITS };
CLASSES.apiEmbed = { ...CLASSES.embed, limits: ACCOUNT_LIMITS };

function operation(className, tools = [], toolProfiles = []) {
  const { model, ...rest } = structuredClone(CLASSES[className]);
  return {
    version: GATEWAY_POLICY_VERSION,
    ...rest,
    models: [model],
    providerModels: { [model]: MODEL_IDS[model] },
    tools: [...tools],
    toolProfiles: [...toolProfiles],
    quotaTtlSeconds: QUOTA_WINDOW_SECONDS,
    leaseTtlSeconds: Math.ceil(rest.maxProviderMs / 1000) + 10,
  };
}

// Flow text length is bounded by the HTTP envelope and provider context.
function flowText(className, tools, toolProfiles) {
  const profile = operation(className, tools, toolProfiles);
  profile.outputReservationTokens = profile.maxOutputTokens;
  profile.maxOutputTokens = null;
  profile.maxInputBytes = Number.MAX_SAFE_INTEGER;
  Object.assign(profile.context, {
    maxHistoryTurns: Number.MAX_SAFE_INTEGER, maxHistoryBytes: Number.MAX_SAFE_INTEGER,
    maxSystemBytes: Number.MAX_SAFE_INTEGER,
  });
  profile.maxProviderMs = 600_000;
  profile.leaseTtlSeconds = profile.maxProviderMs / 1000 + 10;
  profile.maxResponseBytes = 2 * MIB;
  if (profile.stream) Object.assign(profile.stream, {
    maxEvents: Number.MAX_SAFE_INTEGER, maxEventBytes: 4 * MIB,
    maxStreamBytes: Number.MAX_SAFE_INTEGER, maxUpstreamBytes: 64 * MIB, maxLineBytes: 4 * MIB,
  });
  return profile;
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

/**
 * Approved, versioned product x operation table (data, not code defaults).
 * The evaluator below stays fail-closed: anything not listed is denied. Legacy
 * /v1 routes do not use this helper. Here, "dictation" covers desktop and
 * Android installations, and "api" is authenticated with developer keys.
 */
export const GATEWAY_CAPABILITY_PROFILES = deepFreeze({
  web: {
    web_chat: operation('stream'),
    web_generate: operation('long'),
    web_embed: operation('embed'),
  },
  flow: {
    flow_chat: flowText('stream', [TOOL_SEARCH], ['flow_apps', 'flow_control']),
    flow_solve: flowText('long'),
    flow_ask: flowText('long', [TOOL_SEARCH]),
    flow_cleanup: flowText('short'),
    flow_command: flowText('short'),
    flow_speak: operation('speak'),
    flow_control: Object.assign(operation('control'), { imagesOnly: true, jsonOnly: true, outputSchema: 'control_action' }),
  },
  interview: {
    interview_chat: operation('interviewStream'),
    interview_answer: operation('interviewLong'),
    interview_agent: operation('interviewLong', [TOOL_SEARCH]),
  },
  dictation: {
    dictation_cleanup: operation('short'),
    dictation_ask: operation('long', [TOOL_SEARCH]),
    dictation_command: operation('short'),
    dictation_speak: operation('speak'),
  },
  flow_android: {
    android_control: { ...operation('androidControl'), textOnly: true, jsonOnly: true, outputSchema: 'android_action' },
    android_navigation_plan: { ...operation('androidNavigationPlan'), textOnly: true, jsonOnly: true, outputSchema: 'android_navigation_plan' },
    android_next_step: { ...operation('androidNextStep'), textOnly: true, jsonOnly: true, outputSchema: 'android_next_step' },
    android_screen_help: { ...operation('androidScreenHelp'), imagesOnly: true, androidScreenHelpOnly: true },
  },
  api: {
    api_chat: operation('apiStream'),
    api_generate: operation('apiLong'),
    api_embed: operation('apiEmbed'),
  },
});

const PROFILE_NUMBERS = [
  'maxInputBytes', 'maxOutputTokens', 'maxProviderMs', 'maxResponseBytes', 'quotaTtlSeconds', 'leaseTtlSeconds',
];

const CONTEXT_FIELDS = [
  'maxHistoryTurns', 'maxHistoryBytes', 'maxSystemBytes',
  'maxAttachments', 'maxAttachmentBytes', 'maxTotalAttachmentBytes',
];

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/** Throws if a profile table is missing an alias map, limit or bound. */
export function assertValidGatewayProfiles(profiles) {
  for (const [product, operations] of Object.entries(profiles)) {
    for (const [name, profile] of Object.entries(operations)) {
      const where = `${product}/${name}`;
      if (!['generate', 'stream', 'embed', 'speak', 'live'].includes(profile.kind)) throw new Error(`${where}: bad kind`);
      if (!profile.models.length || profile.models.some(alias => typeof profile.providerModels[alias] !== 'string')) {
        throw new Error(`${where}: every alias needs a provider model`);
      }
      for (const field of PROFILE_NUMBERS) {
        if (product === 'flow' && field === 'maxOutputTokens' && profile[field] === null &&
            positiveInt(profile.outputReservationTokens)) continue;
        if (!positiveInt(profile[field])) throw new Error(`${where}: ${field}`);
      }
      for (const field of ['requests', 'tokens', 'concurrent']) {
        if (!positiveInt(profile.limits[field])) throw new Error(`${where}: limits.${field}`);
      }
      if (profile.leaseTtlSeconds * 1000 <= profile.maxProviderMs) throw new Error(`${where}: lease too short`);
      if (profile.kind !== 'embed' && profile.kind !== 'speak') {
        for (const field of CONTEXT_FIELDS) {
          if (!Number.isSafeInteger(profile.context?.[field]) || profile.context[field] < 0) throw new Error(`${where}: context.${field}`);
        }
      }
      if (profile.kind === 'stream') {
        for (const value of Object.values(profile.stream)) if (!positiveInt(value)) throw new Error(`${where}: stream`);
      }
      if (profile.kind === 'speak' && !positiveInt(profile.speak?.maxChars)) throw new Error(`${where}: speak`);
      if (profile.kind === 'embed' && !(positiveInt(profile.embed.dimensions) && positiveInt(profile.embed.maxTexts))) {
        throw new Error(`${where}: embed`);
      }
    }
  }
  return profiles;
}

// Total UTF-8 bytes of the text or texts. Anything unreadable counts as too big.
function inputBytes(input) {
  if (!isPlainObject(input)) return Infinity;
  const text = ownValue(input, 'text');
  const texts = ownValue(input, 'texts');
  const parts = typeof text === 'string' ? [text] : Array.isArray(texts) ? texts : [];
  let total = 0;
  for (const part of parts) {
    if (typeof part !== 'string') return Infinity;
    total += Buffer.byteLength(part, 'utf8');
  }
  return total;
}

// Checks history, system prompt and attachments against the profile context limits.
// A missing context means zero: the extra fields are denied (fail closed).
function contextDenial(input, profile) {
  if (!isPlainObject(input)) return null;
  const context = ownValue(profile, 'context');
  const limit = name => (isPlainObject(context) && Number.isSafeInteger(ownValue(context, name)) ? ownValue(context, name) : 0);
  const history = ownValue(input, 'history');
  const system = ownValue(input, 'systemInstruction');
  if (history !== undefined) {
    if (!Array.isArray(history) || history.length > limit('maxHistoryTurns')) return 'history_too_long';
    let bytes = 0;
    for (const turn of history) {
      const text = isPlainObject(turn) ? ownValue(turn, 'text') : undefined;
      if (typeof text !== 'string') return 'history_too_long';
      bytes += Buffer.byteLength(text, 'utf8');
      // Tool calls and results count toward the same history budget. Absent fields add nothing.
      for (const field of ['toolCalls', 'toolResults']) {
        const payload = ownValue(turn, field);
        if (payload !== undefined) bytes += Buffer.byteLength(JSON.stringify(payload) ?? '', 'utf8');
      }
    }
    if (bytes > limit('maxHistoryBytes')) return 'history_too_long';
  }
  if (system !== undefined &&
      (typeof system !== 'string' || Buffer.byteLength(system, 'utf8') > limit('maxSystemBytes'))) {
    return 'input_too_large';
  }
  if (ownValue(profile, 'imagesOnly') === true && ownValue(input, 'files') !== undefined) return 'attachment_not_allowed';
  const items = [];
  for (const name of ['images', 'files']) {
    const list = ownValue(input, name);
    if (list === undefined) continue;
    if (!Array.isArray(list)) return 'attachment_not_allowed';
    items.push(...list);
  }
  if (items.length > limit('maxAttachments')) return 'attachment_not_allowed';
  let total = 0;
  for (const item of items) {
    const bytes = isPlainObject(item) ? decodedBase64Bytes(ownValue(item, 'data')) : -1;
    if (bytes < 1 || bytes > limit('maxAttachmentBytes')) return 'attachment_not_allowed';
    total += bytes;
  }
  return total > limit('maxTotalAttachmentBytes') ? 'attachment_not_allowed' : null;
}

// Structured tool calls are opt-in and fail closed: the profile must list the tool profile, the
// declarations must come with it, and named provider tools or JSON mode cannot be mixed in.
function toolProfileDenial(input, namedTools, profile) {
  if (!isPlainObject(input)) return null;
  const toolProfile = ownValue(input, 'toolProfile');
  const declarations = ownValue(input, 'functionDeclarations');
  if (toolProfile === undefined && declarations === undefined) {
    const history = ownValue(input, 'history');
    const hasToolTurn = Array.isArray(history) && history.some(turn =>
      isPlainObject(turn) && (ownValue(turn, 'toolCalls') !== undefined || ownValue(turn, 'toolResults') !== undefined));
    return hasToolTurn ? 'tool_not_allowed' : null;
  }
  const allowed = nameSet(ownValue(profile, 'toolProfiles') ?? []);
  if (!allowed || typeof toolProfile !== 'string' || !TOOL_PROFILES.includes(toolProfile) || !allowed.has(toolProfile)) {
    return 'tool_not_allowed';
  }
  if (!Array.isArray(declarations) || declarations.length === 0 || declarations.length > TOOL_LIMITS.maxDeclarations) {
    return 'tool_not_allowed';
  }
  if (Array.isArray(namedTools) && namedTools.length > 0) return 'tool_not_allowed';
  if (ownValue(input, 'responseFormat') !== undefined) return 'tool_not_allowed';
  return null;
}

function profileFor(product, operation, profiles) {
  if (!isName(product) || !isName(operation) || !isPlainObject(profiles)) return null;
  const productProfiles = ownValue(profiles, product);
  if (!isPlainObject(productProfiles)) return null;
  const profile = ownValue(productProfiles, operation);
  return isPlainObject(profile) ? profile : null;
}

/**
 * Evaluates a new-gateway request against caller-supplied, versioned policy.
 * A policy must explicitly enumerate aliases and named tools. Raw provider tool
 * objects are rejected so future adapters never receive unreviewed tool config.
 */
export function authorizeGatewayCapability(input, profiles = GATEWAY_CAPABILITY_PROFILES) {
  if (!isPlainObject(input)) return { allowed: false, reason: 'policy_unavailable' };
  const profile = profileFor(ownValue(input, 'product'), ownValue(input, 'operation'), profiles);
  const models = profile && nameSet(ownValue(profile, 'models'));
  const availableTools = profile && nameSet(ownValue(profile, 'tools'));
  if (!models || !availableTools) return { allowed: false, reason: 'policy_unavailable' };
  if (!models.has(ownValue(input, 'model'))) {
    return { allowed: false, reason: 'model_not_allowed' };
  }
  const toolsProperty = Object.getOwnPropertyDescriptor(input, 'tools');
  if (toolsProperty && !Object.hasOwn(toolsProperty, 'value')) {
    return { allowed: false, reason: 'tool_not_allowed' };
  }
  if (toolsProperty?.value !== undefined) {
    const requestedTools = nameSet(toolsProperty.value);
    if (!requestedTools || [...requestedTools].some(name => !availableTools.has(name))) {
      return { allowed: false, reason: 'tool_not_allowed' };
    }
    // Some negotiated tools replace, rather than supplement, other routes.
    // A workflow-only Live session must never mix direct tools with its signal.
    const exclusiveTools = nameSet(ownValue(profile, 'exclusiveTools') ?? []);
    if (!exclusiveTools || (requestedTools.size > 1 && [...requestedTools].some(name => exclusiveTools.has(name)))) {
      return { allowed: false, reason: 'tool_not_allowed' };
    }
  }
  if (ownValue(profile, 'outputSchema') === 'android_navigation_plan' && !validAndroidNavigationInput(ownValue(input, 'input'))) {
    return { allowed:false, reason:'navigation_input_required' };
  }
  if (ownValue(profile, 'outputSchema') === 'android_next_step' && !validAndroidNextStepInput(ownValue(input, 'input'))) {
    return { allowed:false, reason:'semantic_observation_required' };
  }
  if (ownValue(profile, 'androidScreenHelpOnly') === true &&
      !validAndroidScreenHelpInput(ownValue(input, 'input'))) {
    return { allowed:false, reason:'visual_input_required' };
  }
  if (ownValue(profile, 'textOnly') === true) {
    const payload = ownValue(input, 'input');
    if (!isPlainObject(payload) || Reflect.ownKeys(payload).length !== 1 || !isName(ownValue(payload, 'text'))) {
      return { allowed: false, reason: 'text_only_required' };
    }
  }
  if (inputBytes(ownValue(input, 'input')) > (ownValue(profile, 'maxInputBytes') ?? Infinity)) {
    return { allowed: false, reason: 'input_too_large' };
  }
  const toolDenied = toolProfileDenial(ownValue(input, 'input'), toolsProperty?.value, profile);
  if (toolDenied) return { allowed: false, reason: toolDenied };
  const denied = contextDenial(ownValue(input, 'input'), profile);
  if (denied) return { allowed: false, reason: denied };
  return { allowed: true, profile };
}
