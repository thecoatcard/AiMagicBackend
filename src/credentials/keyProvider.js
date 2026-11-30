import { config } from '../config.js';
import { createEnvironmentKeyRing } from './environmentKeyProvider.js';

let provider;

/**
 * Resolves the self-managed, no-cost keyring from the host environment. There
 * is intentionally no plaintext or generated-key fallback: deployment must
 * supply an explicit active secret before credential work is allowed.
 */
export function getCredentialKeyProvider() {
  if (!provider) {
    provider = createEnvironmentKeyRing({
      activeKeyId: config.credentialKmsActiveKeyId,
      activeBase64Key: config.credentialKmsActiveKeyBase64,
      previousKeysJson: config.credentialKmsPreviousKeysJson,
    });
  }
  return provider;
}
