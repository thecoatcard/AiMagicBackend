import { GATEWAY_CAPABILITY_PROFILES } from './capabilityPolicy.js';

const STALE_MARGIN_MS = 60_000;
const DEFAULT_MAX_PROVIDER_MS = 120_000;
const PENDING = new Set(['ADMITTED', 'RESERVED', 'DISPATCHING']);

export function projectRequestState(state, createdAt, maxProviderMs, now = Date.now()) {
  if (!PENDING.has(state)) return state;
  const start = createdAt instanceof Date ? createdAt.getTime()
    : typeof createdAt === 'number' ? createdAt
      : typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  const deadline = Number.isSafeInteger(maxProviderMs) && maxProviderMs > 0 ? maxProviderMs : DEFAULT_MAX_PROVIDER_MS;
  return Number.isFinite(start) && now - start > deadline + STALE_MARGIN_MS ? 'UNRESOLVED' : state;
}

/** Project both backing stores at the same policy boundary without changing their rows. */
export function projectGatewayStatus(status, product, { profiles = GATEWAY_CAPABILITY_PROFILES, now = Date.now() } = {}) {
  const maxProviderMs = profiles[product]?.[status.operation]?.maxProviderMs;
  const state = projectRequestState(status.state, status.created_at, maxProviderMs, now);
  return state === status.state ? status : { ...status, state };
}
