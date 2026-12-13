import { selectGatewayCredentialId } from '../db/credentials.js';
import { GATEWAY_CAPABILITY_PROFILES } from './capabilityPolicy.js';
import { pilotLiveProfiles, mergeLiveProfiles } from './liveProfiles.js';
import { createCoatcardLiveGrant } from './live/coatcardLiveGrant.js';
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
  coatcardGrant = createCoatcardLiveGrant(),
  profiles = mergeLiveProfiles(GATEWAY_CAPABILITY_PROFILES, pilotLiveProfiles(coatcardGrant.enabled)),
  createUpstreamImpl = createGeminiLiveUpstream,
} = {}) {
  return {
    profiles,
    authorizeCoatcard: coatcardGrant.authorize,

    async prepareLive({ user, profile, input }) {
      if (profile?.kind !== 'live') return null;
      const providerModel = profile.providerModels?.[input?.model];
      if (typeof providerModel !== 'string' || !profile.live?.limits || !profile.live?.config) {
        return null;
      }
      const [credentialId, assignedModel] = await Promise.all([
        selectCredential({ product: user.product }),
        getAssignedModel(user.product, input.operation),
      ]);
      if (!credentialId) return null;
      return {
        credentialId,
        providerModel: assignedModel ?? providerModel,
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
      return createUpstreamImpl({
        credentialId: handle.credentialId,
        credentialLease: handle.credentialLease,
        providerModel,
        config: profile.live.config,
        closeTimeoutMs: handle.limits.upstreamCloseTimeoutMs,
      });
    },
  };
}
