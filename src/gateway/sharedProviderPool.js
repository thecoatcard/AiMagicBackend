import {
  acquireGatewayCredential, getActiveCredentialMaterial, releaseGatewayCredential,
} from '../db/credentials.js';

async function acquire({ product, ttlMs, credentialId }) {
  const requested = await acquireGatewayCredential({ product, ttlMs, credentialId });
  return requested ?? acquireGatewayCredential({ product, ttlMs, excludeIds: [credentialId] });
}

// MongoDB owns this lease across processes and Redis failovers.
export const sharedProviderPool = {
  acquire,
  read: lease => getActiveCredentialMaterial(lease.credentialId, { lease }),
  release: lease => releaseGatewayCredential(lease),
};
