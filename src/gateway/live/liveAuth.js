// Production auth checks for Live. Loaded lazily so tests can inject their own.

/** True only while the installation and the account are both still active. */
export async function isInstallationAuthorized({ accountEmail, installationId, product }) {
  const [{ getActiveInstallation }, { getUserForLogin }] = await Promise.all([
    import('../../db/installations.js'),
    import('../../db/users.js'),
  ]);
  const android = product === 'flow_android';
  const [installation, user] = await Promise.all([
    android ? getActiveInstallation(installationId, { authoritative: true }) : getActiveInstallation(installationId),
    android ? getUserForLogin(accountEmail, { authoritative: true }) : getUserForLogin(accountEmail),
  ]);
  if (android) {
    const [{ config }, { credentialMatchesAccount, isCanonicalAccountId }] = await Promise.all([
      import('../../config.js'), import('../../auth/credentialIdentity.js'),
    ]);
    if (!config.flowAndroidEnabled || installation?.platform !== 'android' ||
        !isCanonicalAccountId(installation.account_id) || !credentialMatchesAccount(installation.account_id, user)) return false;
  }
  return Boolean(installation && installation.account_email === accountEmail &&
    installation.product === product && user && user.status === 'active');
}

/** Validates a fresh installation access token and reports its expiry in ms. */
export async function validateLiveAccessToken(token) {
  const [{ validateInstallationAccessToken }, { default: jwt }] = await Promise.all([
    import('../../auth/v2Session.js'),
    import('jsonwebtoken'),
  ]);
  const result = await validateInstallationAccessToken(token);
  if (!result.valid) return { valid: false };
  const exp = jwt.decode(token)?.exp;
  return Number.isFinite(exp) ? { ...result, expiresAt: exp * 1000 } : { valid: false };
}

/** Expiry (ms) of an access token the auth hook already verified. */
export async function accessTokenExpiryMs(authorizationHeader) {
  const token = /^Bearer (.+)$/.exec(authorizationHeader ?? '')?.[1];
  if (!token) return null;
  const { default: jwt } = await import('jsonwebtoken');
  const exp = jwt.decode(token)?.exp;
  return Number.isFinite(exp) ? exp * 1000 : null;
}
