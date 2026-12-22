import { config } from '../config.js';

export async function invalidateDeveloperAccounts(emails, log = console, { confirm = false } = {}) {
  if (!config.developerApiEnabled || emails.length === 0) return;

  const accounts = new Set(emails.filter(email => typeof email === 'string' && email).map(email => email.toLowerCase()));
  if (accounts.size === 0) return;
  // Load lazily because the key cache reads users from Mongo on a cache miss.
  const keyCache = import('./keyCache.js');
  await Promise.all([...accounts].map(async email => {
    try {
      const { invalidateAccount } = await keyCache;
      await invalidateAccount(email);
    } catch (error) {
      if (confirm) throw error;
      log.warn('[Developer API] Account key cache invalidation failed');
    }
  }));
}
