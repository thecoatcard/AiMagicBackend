export const SHARED_PROVIDER_PRODUCT = 'shared';

// These products use the first shared hourly balance rollout. A shared lease
// is stored under one product label so the same key cannot be leased twice
// through different app or API routes.
export const SHARED_PROVIDER_PRODUCTS = Object.freeze([
  'api', 'web', 'flow', 'interview', 'dictation',
]);

export function credentialProductForPool(product, mode) {
  // Android can consume the existing shared pool, but Android-only credential
  // scopes must not enlarge the set of provider keys available to old clients.
  return mode === 'enforce' && (product === 'flow_android' || SHARED_PROVIDER_PRODUCTS.includes(product))
    ? SHARED_PROVIDER_PRODUCT
    : product;
}
