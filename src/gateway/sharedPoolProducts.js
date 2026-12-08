export const SHARED_PROVIDER_PRODUCT = 'shared';

// These products use the first shared hourly balance rollout. A shared lease
// is stored under one product label so the same key cannot be leased twice
// through different app or API routes.
export const SHARED_PROVIDER_PRODUCTS = Object.freeze([
  'api', 'web', 'flow', 'interview', 'dictation',
]);

export function credentialProductForPool(product, mode) {
  return mode === 'enforce' && SHARED_PROVIDER_PRODUCTS.includes(product)
    ? SHARED_PROVIDER_PRODUCT
    : product;
}
