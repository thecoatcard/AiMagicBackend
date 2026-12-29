import { selectGatewayCredentialId } from '../db/credentials.js';
import { config } from '../config.js';
import { credentialProductForPool } from './sharedPoolProducts.js';
import { providerModelFamily } from './textModelSelection.js';
import { GATEWAY_CAPABILITY_PROFILES } from './capabilityPolicy.js';
import { ANDROID_WORKFLOW_VOICE_INSTRUCTION, FLOW_WORKFLOW_VOICE_INSTRUCTION, LIVE_CAPABILITY_PROFILES, mergeLiveProfiles } from './liveProfiles.js';
import { createGeminiLiveUpstream } from './live/geminiLiveUpstream.js';

/**
 * Builds the server-owned Live gateway wiring (profiles, prepareLive, createUpstream).
 * Preparation does no provider I/O: it only validates the live profile and selects
 * an active encrypted credential ID. The Live durability layer takes the leases and
 * the upstream decrypts the credential inside connect().
 */
export function createGatewayLiveWiring({
  selectCredential = selectGatewayCredentialId,
  getAssignedModel = async () => null,
  poolMode = () => config.gatewaySharedPoolMode,
  profiles = mergeLiveProfiles(GATEWAY_CAPABILITY_PROFILES, LIVE_CAPABILITY_PROFILES),
  createUpstreamImpl = createGeminiLiveUpstream,
} = {}) {
  return {
    profiles,

    async prepareLive({ user, profile, input, signal }) {
      signal?.throwIfAborted();
      if (profile?.kind !== 'live') return null;
      const providerModel = profile.providerModels?.[input?.model];
      if (typeof providerModel !== 'string' || !profile.live?.limits || !profile.live?.config) {
        return null;
      }
      const credentialPoolProduct = credentialProductForPool(user.product, poolMode());
      const [credentialId, assignedModel] = await Promise.all([
        selectCredential({ product: credentialPoolProduct }),
        getAssignedModel(user.product, input.operation),
      ]);
      signal?.throwIfAborted();
      if (!credentialId) return null;
      return {
        credentialId,
        providerModel: providerModelFamily(assignedModel) === 'live' ? assignedModel : providerModel,
        ...(credentialPoolProduct !== user.product && { credentialPoolProduct }),
        reservation: {
          limits: { ...profile.limits },
          units: { requests: 1, tokens: profile.estimatedTokens, concurrent: 1 },
          quotaTtlSeconds: profile.quotaTtlSeconds,
          leaseTtlSeconds: profile.leaseTtlSeconds,
        },
        limits: profile.live.limits,
      };
    },

    createUpstream({ handle }) {
      const profile = profiles[handle.product]?.[handle.operation];
      // Tickets issued before routing was introduced have only the static alias.
      const providerModel = handle.providerModel ?? profile?.providerModels?.[handle.model];
      if (profile?.kind !== 'live' || typeof providerModel !== 'string' || !profile.live?.config) {
        throw new Error('Live profile unavailable');
      }
      const toolNames = new Set(handle.tools ?? []);
      const liveConfig = { ...profile.live.config };
      if (handle.product === 'flow' && handle.operation === 'flow_voice' && toolNames.has('flow_workflow')) {
        // Negotiation rejects mixed sets before admission. Guard the persisted
        // handle as well, and never expose the new instruction to a legacy client.
        if (toolNames.size !== 1) throw new Error('Invalid exclusive Live workflow');
        liveConfig.systemInstruction = FLOW_WORKFLOW_VOICE_INSTRUCTION;
      }
      if (handle.product === "flow_android" && handle.operation === "android_voice" && toolNames.has("android_workflow")) {
        if (toolNames.size !== 1) throw new Error("Invalid Android Live workflow");
        liveConfig.systemInstruction = ANDROID_WORKFLOW_VOICE_INSTRUCTION;
      }
      if (Array.isArray(liveConfig.toolDeclarations)) {
        liveConfig.toolDeclarations = liveConfig.toolDeclarations.filter(tool => toolNames.has(tool.name));
      }
      return createUpstreamImpl({
        credentialId: handle.credentialId,
        credentialLease: handle.credentialLease,
        providerModel,
        config: liveConfig,
        closeTimeoutMs: handle.limits.upstreamCloseTimeoutMs,
      });
    },
  };
}
