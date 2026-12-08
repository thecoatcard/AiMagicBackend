import { describe, expect, it } from 'vitest';
import { canUseDeveloperApi } from '../../src/developer/access.js';

const premiumBeta = {
  plan: 'premium', role: 'user', status: 'active', developerApiAccess: true,
  premiumExpiresAt: '9999-01-01T00:00:00.000Z',
};
const privateBeta = { publicAccess: false };

describe('canUseDeveloperApi', () => {
  it('allows an active premium beta account', () => {
    expect(canUseDeveloperApi(premiumBeta, privateBeta)).toEqual({ allowed: true });
  });

  it('returns premium_required for a free user even with public access', () => {
    expect(canUseDeveloperApi({ ...premiumBeta, plan: 'free' }, { publicAccess: true }))
      .toEqual({ allowed: false, code: 'premium_required' });
  });

  it.each(['admin', 'owner'])('allows staff member %s without premium', role => {
    expect(canUseDeveloperApi({ ...premiumBeta, plan: 'free', role }, privateBeta))
      .toEqual({ allowed: true });
  });

  it('refuses a blocked account even for staff with public access', () => {
    expect(canUseDeveloperApi({ ...premiumBeta, status: 'blocked', role: 'owner' }, { publicAccess: true }))
      .toEqual({ allowed: false, code: 'account_blocked' });
  });

  it('refuses premium accounts without beta access until public access is on', () => {
    const account = { ...premiumBeta, developerApiAccess: false };
    expect(canUseDeveloperApi(account, privateBeta)).toEqual({ allowed: false, code: 'premium_required' });
    expect(canUseDeveloperApi(account, { publicAccess: true })).toEqual({ allowed: true });
  });

  it('requires the active status for existing accounts', () => {
    expect(canUseDeveloperApi({ ...premiumBeta, status: null }, privateBeta))
      .toEqual({ allowed: false, code: 'premium_required' });
  });

  it.each(['2000-01-01T00:00:00.000Z', 'invalid'])('refuses premium with expiry %s before the sweep', premiumExpiresAt => {
    expect(canUseDeveloperApi({ ...premiumBeta, premiumExpiresAt }, privateBeta))
      .toEqual({ allowed: false, code: 'premium_required' });
  });

  it('supports Mongo user documents and legacy premium without a stored expiry', () => {
    const user = { plan: 'premium', role: 'user', status: 'active', developer_api_access: true };
    expect(canUseDeveloperApi(user, privateBeta)).toEqual({ allowed: true });
    expect(canUseDeveloperApi({ ...user, premium_expires_at: new Date(0) }, privateBeta))
      .toEqual({ allowed: false, code: 'premium_required' });
  });
});
