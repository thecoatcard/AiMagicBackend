import { countActiveGatewayCredentials, createEncryptedCredential } from '../db/credentials.js';

// Default credential scopes match the products accepted by db/installations.js.
export const DEFAULT_GATEWAY_PRODUCTS = Object.freeze(['web', 'flow', 'dictation', 'interview']);

// The gateway also serves the developer API with explicitly scoped provider keys.
export const GATEWAY_PRODUCTS = Object.freeze([...DEFAULT_GATEWAY_PRODUCTS, 'api']);

/**
 * First-run bootstrap for the AI gateway. The gateway only uses envelope-encrypted
 * credentials in MongoDB, never GEMINI_KEYS directly. When no active platform
 * credential exists yet, store each environment key as an encrypted, product-scoped
 * credential. If any active credential exists this does nothing, so a key an
 * operator disabled or rotated is never brought back. Key values are never logged.
 */
export async function seedGatewayCredentials({
  keys,
  products = DEFAULT_GATEWAY_PRODUCTS,
  countActive = countActiveGatewayCredentials,
  create = createEncryptedCredential,
}) {
  const unique = [...new Set(keys)];
  if (unique.length === 0) return { status: 'no_keys', seeded: 0 };
  if (await countActive() > 0) return { status: 'already_present', seeded: 0 };
  for (const material of unique) {
    await create({ material, scope: { products: [...products] } });
  }
  return { status: 'seeded', seeded: unique.length };
}
