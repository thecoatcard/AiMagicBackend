/** Legacy credentials are compatible only until the email has been retired. */
export function credentialMatchesAccount(boundId, account) {
  if (!account) return false;
  if (boundId == null) return account.has_retirement !== true;
  return account._id != null && String(account._id) === boundId;
}

export function credentialAccountId(account) {
  return account?._id != null ? String(account._id) : undefined;
}
