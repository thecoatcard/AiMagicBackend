// Product usage entitlement only. The caller must supply an authoritative,
// immutable installation principal, never role or identity data from a payload.
const OWNER_PRODUCTS = new Set(['flow', 'dictation', 'interview', 'coatcard', 'web']);
const ACCOUNT_ID = /^[a-f0-9]{24}$/;
export const OWNER_UNLIMITED_RESERVATION = Symbol('owner-product-usage-unlimited');

export function hasUnlimitedProductEntitlement(principal) {
  return principal?.valid === true && principal.role === 'owner' &&
    OWNER_PRODUCTS.has(principal.product) &&
    typeof principal.accountId === 'string' && ACCOUNT_ID.test(principal.accountId) &&
    principal.accountId === principal.verifiedAccountId;
}

// Keep units/counters, expiry, replay markers, cross-product shared-account
// limits, global provider constraints, and the original concurrency cap.
// Zero is the Redis script's disabled-product-cap sentinel.
export function applyOwnerProductEntitlement(reservation, principal) {
  if (!reservation || !hasUnlimitedProductEntitlement(principal)) return reservation;
  return {
    ...reservation,
    [OWNER_UNLIMITED_RESERVATION]: true,
    limits: { ...reservation.limits, requests: 0, tokens: 0 },
  };
}
