import {
  acquireGatewayCredential, getActiveCredentialMaterial, releaseGatewayCredential,
} from '../db/credentials.js';
import { config } from '../config.js';
import { credentialProductForPool } from './sharedPoolProducts.js';
import { sharedPoolShadow } from './sharedPoolShadow.js';

export function createSharedProviderPool({
  acquireCredential = (...args) => acquireGatewayCredential(...args),
  readMaterial = (...args) => getActiveCredentialMaterial(...args),
  releaseCredential = (...args) => releaseGatewayCredential(...args),
  poolMode = () => config.gatewaySharedPoolMode,
  collect = () => config.gatewayDecisionShadowEnabled,
  shadow = sharedPoolShadow,
  clock = () => performance.now(),
} = {}) {
  async function acquire({ product, ttlMs, credentialId, excludeIds = [] }) {
    const mode = poolMode();
    const poolProduct = credentialProductForPool(product, mode);
    const excluded = new Set(excludeIds.map(id => id.toLowerCase()));
    const wanted = credentialId.toLowerCase();
    const attemptedPreferred = !excluded.has(wanted);
    const observing = mode === 'enforce' && poolProduct === 'shared' && collect();
    const start = observing ? clock() : 0;
    let missedPreferred = false, databaseError = false;
    try {
      const requested = attemptedPreferred && await acquireCredential({ product: poolProduct, ttlMs, credentialId });
      if (requested) return requested;
      missedPreferred = attemptedPreferred;
      excluded.add(wanted);
      if (excluded.size > 100) return null; // Do not discard restrictions to fit the DB contract.
      if (observing) return await acquireCredential({ product: poolProduct, ttlMs, excludeIds: [...excluded] });
      return acquireCredential({ product: poolProduct, ttlMs, excludeIds: [...excluded] });
    } catch (error) {
      databaseError = true;
      throw error;
    } finally {
      if (observing) {
        try { shadow.lease(product, { elapsedMs: clock() - start, attemptedPreferred, missedPreferred, databaseError }); }
        catch { /* Advisory instrumentation cannot modify the lease result. */ }
      }
    }
  }
  return { acquire, read: lease => readMaterial(lease.credentialId, { lease }), release: lease => releaseCredential(lease) };
}

// MongoDB owns this lease across processes and Redis failovers.
export const sharedProviderPool = createSharedProviderPool();
