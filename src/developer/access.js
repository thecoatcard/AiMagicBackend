import { config } from '../config.js';

export function canUseDeveloperApi(account, { publicAccess = config.developerApiPublic } = {}) {
  if (account?.status === 'blocked') return { allowed: false, code: 'account_blocked' };
  if (account?.status !== 'active') return { allowed: false, code: 'premium_required' };

  // The key cache uses camelCase, while the console reads Mongo user documents.
  const betaAccess = account.developerApiAccess ?? account.developer_api_access;
  const expiresAt = account.premiumExpiresAt ?? account.premium_expires_at;
  const hasPremium = account.plan === 'premium' && (expiresAt == null || new Date(expiresAt).getTime() > Date.now());
  const isStaff = account.role === 'admin' || account.role === 'owner';
  if ((hasPremium || isStaff) && (betaAccess === true || publicAccess === true)) return { allowed: true };
  return { allowed: false, code: 'premium_required' };
}
