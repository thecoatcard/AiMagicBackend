/** Legacy credentials are compatible only until the email has been retired. */
export function credentialMatchesAccount(boundId, account) {
  if (!account) return false;
  if (boundId == null) return account.has_retirement !== true;
  return account._id != null && String(account._id) === boundId;
}

export function credentialAccountId(account) {
  return account?._id != null ? String(account._id) : undefined;
}

// Immutable database IDs are opaque bounded identifiers, not account aliases.
// Keep existing legacy resolution semantics separate from verified identity.
export function isCanonicalAccountId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
