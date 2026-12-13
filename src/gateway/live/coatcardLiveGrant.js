const PAIR = /^([a-f0-9]{24}):([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

/** Independently verified immutable account/installation grants; never infer from plan or email. */
export function createCoatcardLiveGrant({
  enabled = process.env.GATEWAY_COATCARD_LIVE_ENABLED === 'true',
  allowlist = process.env.GATEWAY_COATCARD_LIVE_GRANTS ?? '',
  findUser = async (email) => (await import('../../db/users.js')).getUserForLogin(email),
  findInstallation = async (id) => (await import('../../db/installations.js')).getActiveInstallation(id),
} = {}) {
  const entries = allowlist.trim() ? allowlist.split(',').map(x => PAIR.exec(x.trim())) : [];
  const valid = enabled === true && entries.length > 0 && entries.length <= 25 && entries.every(Boolean);
  const grantsByInstallation = new Map();
  if (valid) {
    for (const [, account, installation] of entries) {
      const key = installation.toLowerCase();
      const id = account.toLowerCase();
      if (grantsByInstallation.has(key) && grantsByInstallation.get(key) !== id) {
        grantsByInstallation.clear();
        break;
      }
      grantsByInstallation.set(key, id);
    }
  }

  return {
    enabled: grantsByInstallation.size > 0,
    async authorize({ accountEmail, installationId, product }) {
      if (product !== 'coatcard' || typeof accountEmail !== 'string' || typeof installationId !== 'string') return false;
      const expectedAccountId = grantsByInstallation.get(installationId);
      if (!expectedAccountId) return false;
      let timer;
      try {
        const rows = await Promise.race([
          Promise.all([findUser(accountEmail), findInstallation(installationId)]),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 2000); timer.unref?.(); }),
        ]);
        if (!rows) return false;
        const [user, installation] = rows;
        return Boolean(user?.status === 'active' && user.email?.toLowerCase() === accountEmail.toLowerCase() &&
          user._id?.toString() === expectedAccountId && installation?.installation_id === installationId &&
          installation.account_email === accountEmail.toLowerCase() && installation.product === 'coatcard' &&
          installation.state === 'active' && installation.revoked_at == null);
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
