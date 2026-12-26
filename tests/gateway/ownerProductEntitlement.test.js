import { describe, expect, it } from 'vitest';
import { applyOwnerProductEntitlement, hasUnlimitedProductEntitlement, OWNER_UNLIMITED_RESERVATION } from '../../src/gateway/ownerProductEntitlement.js';

const owner = { valid: true, role: 'owner', product: 'flow', accountId: 'a'.repeat(24), verifiedAccountId: 'a'.repeat(24) };
const reservation = {
  limits: { requests: 120, tokens: 400000, concurrent: 2 },
  units: { requests: 1, tokens: 8192, concurrent: 1 },
  quotaTtlSeconds: 3600, leaseTtlSeconds: 120,
  sharedAccountQuota: { mode: 'enforce', requests: 600, tokens: 2000000 },
};

describe('verified owner product entitlement', () => {
  it('disables only native owner usage caps, keeps counters, TTL, concurrency and shared account/provider enforcement', () => {
    const output = applyOwnerProductEntitlement(reservation, owner);
    expect(output.limits).toEqual({ requests: 0, tokens: 0, concurrent: 2 });
    expect(output[OWNER_UNLIMITED_RESERVATION]).toBe(true);
    expect(output.units).toBe(reservation.units);
    expect(output.sharedAccountQuota).toBe(reservation.sharedAccountQuota);
    expect(output.quotaTtlSeconds).toBe(reservation.quotaTtlSeconds);
    expect(output.leaseTtlSeconds).toBe(reservation.leaseTtlSeconds);
    expect(reservation.limits.requests).toBe(120);
  });

  it.each(['flow', 'dictation', 'web', 'interview', 'coatcard'])('applies to native %s', product => {
    expect(hasUnlimitedProductEntitlement({ ...owner, product })).toBe(true);
  });

  it.each([
    null, { ...owner, role: 'admin' }, { ...owner, role: 'user' }, { ...owner, role: 'OWNER' },
    { ...owner, valid: false }, { ...owner, verifiedAccountId: undefined }, { ...owner, verifiedAccountId: 'b'.repeat(24) },
    { ...owner, product: 'api' }, { ...owner, accountId: 'bad', verifiedAccountId: 'bad' },
  ])('does not expand entitlement for a nonowner or unverified principal %j', principal => {
    expect(hasUnlimitedProductEntitlement(principal)).toBe(false);
    expect(applyOwnerProductEntitlement(reservation, principal)).toBe(reservation);
  });
});
