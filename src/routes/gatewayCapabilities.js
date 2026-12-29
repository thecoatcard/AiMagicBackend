import { config } from '../config.js';
import { ANDROID_NAVIGATION_PLAN_OPERATION, androidNavigationPlanEnabled } from '../gateway/androidNavigationPlan.js';
import { ANDROID_NEXT_STEP_OPERATION, androidNextStepEnabled } from '../gateway/androidNextStep.js';
import { ANDROID_SCREEN_HELP_OPERATION, androidScreenHelpEnabled } from '../gateway/androidScreenHelp.js';
import { GATEWAY_CAPABILITY_PROFILES, GATEWAY_POLICY_VERSION } from '../gateway/capabilityPolicy.js';
import { LIVE_CAPABILITY_PROFILES, mergeLiveProfiles } from '../gateway/liveProfiles.js';

function publicLimits(profile) {
  if (profile.kind === 'live') {
    const { maxSessionMs, maxAudioFrameBytes, maxMessageBytes, maxFramesPerSecond } = profile.live.limits;
    return {
      max_session_ms: maxSessionMs,
      max_audio_frame_bytes: maxAudioFrameBytes,
      max_message_bytes: maxMessageBytes,
      max_frames_per_second: maxFramesPerSecond,
    };
  }
  if (profile.kind === 'embed') {
    return {
      max_input_bytes: profile.maxInputBytes,
      max_texts: profile.embed.maxTexts,
      dimensions: profile.embed.dimensions,
    };
  }
  if (profile.kind === 'speak') {
    return { max_input_bytes: profile.maxInputBytes, max_chars: profile.speak.maxChars };
  }
  return {
    max_input_bytes: profile.maxInputBytes,
    max_output_tokens: profile.maxOutputTokens,
    // The public profile limit is an upper bound, not a reservation or a
    // guarantee of available slots. Admission remains authoritative.
    ...(profile.kind === 'stream' && Number.isInteger(profile.limits?.concurrent) && profile.limits.concurrent > 0 && {
      max_concurrent_requests: profile.limits.concurrent,
    }),
    ...(profile.context && {
      max_history_turns: profile.context.maxHistoryTurns,
      max_attachments: profile.context.maxAttachments,
      max_attachment_bytes: profile.context.maxAttachmentBytes,
    }),
  };
}

function summarizeOperations(productProfiles, { httpEnabled, liveEnabled }) {
  if (!productProfiles) return [];
  return Object.entries(productProfiles)
    .filter(([operation]) => operation !== ANDROID_SCREEN_HELP_OPERATION || (httpEnabled && androidScreenHelpEnabled(config)))
    .filter(([operation]) => operation !== ANDROID_NAVIGATION_PLAN_OPERATION || (httpEnabled && androidNavigationPlanEnabled(config)))
    .filter(([operation]) => operation !== ANDROID_NEXT_STEP_OPERATION || (httpEnabled && androidNextStepEnabled(config)))
    .map(([operation, profile]) => ({
    operation,
    kind: profile.kind,
    models: [...profile.models],
    tools: [...profile.tools],
    ...(profile.exclusiveTools && { exclusive_tools: [...profile.exclusiveTools] }),
    enabled: profile.kind === 'live' ? liveEnabled : httpEnabled,
    limits: publicLimits(profile),
  }));
}

/**
 * Capability discovery and gateway availability for authenticated v2 installations.
 * Exposes only client-facing aliases, named tools, and limits: never provider model
 * IDs, credential inventory, or infrastructure details.
 */
export async function gatewayCapabilitiesRoutes(fastify, {
  profiles = mergeLiveProfiles(GATEWAY_CAPABILITY_PROFILES, LIVE_CAPABILITY_PROFILES),
  httpEnabled = false,
  liveEnabled = false,
} = {}) {
  function requireInstallation(request, reply) {
    reply.header('Cache-Control', 'no-store');
    const user = request.user;
    if (user?.sessionVersion !== 'v2' || !user.email || !user.installationId || !user.product) {
      reply.code(401).send({ code: 'UNAUTHORIZED', error: 'Installation session required' });
      return null;
    }
    return user;
  }

  fastify.get('/v1/ai/models', async (request, reply) => {
    const user = requireInstallation(request, reply);
    if (!user) return;
    const productProfiles = Object.hasOwn(profiles, user.product) ? profiles[user.product] : null;
    return {
      policy_version: GATEWAY_POLICY_VERSION,
      product: user.product,
      operations: summarizeOperations(productProfiles, { httpEnabled, liveEnabled }),
    };
  });

  fastify.get('/v1/ai/status', async (request, reply) => {
    const user = requireInstallation(request, reply);
    if (!user) return;
    const productProfiles = Object.hasOwn(profiles, user.product) ? profiles[user.product] : null;
    const hasHttp = Boolean(productProfiles && Object.values(productProfiles).some(p => p.kind !== 'live'));
    const hasLive = Boolean(productProfiles && Object.values(productProfiles).some(p => p.kind === 'live'));
    const http = httpEnabled && hasHttp;
    const live = liveEnabled && hasLive;
    return {
      status: http || live ? 'available' : 'unavailable',
      policy_version: GATEWAY_POLICY_VERSION,
      product: user.product,
      capabilities: { http, live },
    };
  });
}
