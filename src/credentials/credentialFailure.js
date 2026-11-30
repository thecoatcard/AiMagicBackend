import { returnKey, evictUnavailableKey } from '../redis/keyPool.js';

export const CREDENTIALS_UNAVAILABLE_CODE = 'PROVIDER_CREDENTIALS_UNAVAILABLE';
export const CREDENTIALS_UNAVAILABLE_MESSAGE = 'Provider credentials are temporarily unavailable';

/** True for decrypt, KMS and credential-record failures (plaintext mode never raises these). */
export function isCredentialError(err) {
  return typeof err?.code === 'string' && err.code.startsWith('CREDENTIAL_');
}

/**
 * Handles a credential failure for one pool entry. These are not upstream or
 * model failures: they never touch model health or key cooldowns.
 * Returns 'skip' when the ID was evicted (try the next key) or 'fail' when a
 * key provider outage means the caller should stop with a generic 503.
 */
export async function settleCredentialError(key, err) {
  if (err.code === 'CREDENTIAL_UNAVAILABLE') {
    await evictUnavailableKey(key);
    return 'skip';
  }
  await returnKey(key);
  return 'fail';
}
