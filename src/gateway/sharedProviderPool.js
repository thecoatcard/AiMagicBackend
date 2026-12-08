import {
  acquireGatewayCredential, getActiveCredentialMaterial, releaseGatewayCredential,
} from '../db/credentials.js';
import { config } from '../config.js';
import { credentialProductForPool } from './sharedPoolProducts.js';

async function acquire({ product, ttlMs, credentialId }) {
  const poolProduct = credentialProductForPool(product, config.gatewaySharedPoolMode);
  const requested = await acquireGatewayCredential({ product: poolProduct, ttlMs, credentialId });
  return requested ?? acquireGatewayCredential({ product: poolProduct, ttlMs, excludeIds: [credentialId] });
}

// MongoDB owns this lease across processes and Redis failovers.
export const sharedProviderPool = {
  acquire,
  read: lease => getActiveCredentialMaterial(lease.credentialId, { lease }),
  release: lease => releaseGatewayCredential(lease),
};
