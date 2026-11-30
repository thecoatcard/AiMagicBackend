import { config } from '../config.js';
import { getLegacyCredentialMaterial } from '../db/credentials.js';

const CREDENTIAL_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** True only when a pool entry must be decrypted before it can reach the provider. */
export function isLegacyCredentialId(key) {
  return config.legacyCredentialMode === 'encrypted' && typeof key === 'string' && CREDENTIAL_ID.test(key);
}

/**
 * Turns a legacy pool entry into the provider key for one request. In
 * encrypted mode the pool holds credential IDs, so the secret exists only for
 * this call. Anything that is not a credential ID (for example material the
 * gateway already leased) passes through unchanged, as does plaintext mode.
 */
export async function resolveLegacyProviderKey(key) {
  if (!isLegacyCredentialId(key)) return key;
  const material = await getLegacyCredentialMaterial(key);
  if (!material) {
    const error = new Error('Provider credential is unavailable');
    error.code = 'CREDENTIAL_UNAVAILABLE';
    throw error;
  }
  return material;
}
