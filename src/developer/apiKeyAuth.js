import { createHash } from 'node:crypto';
import { touchDeveloperKeyLastUsed } from '../db/developerApiKeys.js';
import { getRedis } from '../redis/client.js';
import { canUseDeveloperApi } from './access.js';
import { isDeveloperApiPublic } from './runtimeFlags.js';
import { hashApiKey, looksLikeApiKey } from './apiKeys.js';
import { ERRORS, openaiError } from './errors.js';
import { lookupKey } from './keyCache.js';

async function recordLastUse(keyId, log) {
  try {
    const redis = getRedis();
    if (redis.status !== 'ready') return;
    const usedAt = new Date();
    const claimed = await redis.set('developer:last-used:' + keyId, '1', 'NX', 'EX', 60);
    if (claimed === 'OK') await touchDeveloperKeyLastUsed(keyId, usedAt);
  } catch {
    log.warn({ keyId }, 'Could not update Developer API key last use');
  }
}

export async function apiKeyAuth(request, reply, { lookup = lookupKey } = {}) {
  const key = /^Bearer +(\S+)$/i.exec(request.headers.authorization)?.[1];
  if (!looksLikeApiKey(key)) return openaiError(reply, 401, ERRORS.invalidApiKey());

  let record;
  try {
    record = await lookup(hashApiKey(key));
  } catch {
    request.log.warn('Developer API key lookup failed');
    return openaiError(reply, 503, ERRORS.serviceUnavailable());
  }

  if (!record) return openaiError(reply, 401, ERRORS.invalidApiKey());
  if (record.revoked) return openaiError(reply, 403, ERRORS.keyRevoked());
  if (!canUseDeveloperApi(record.account, { publicAccess: await isDeveloperApiPublic() }).allowed) {
    return openaiError(reply, 403, ERRORS.premiumRequired());
  }

  const { keyId, scopes, account: { role, plan } } = record;
  const email = record.accountEmail.toLowerCase();
  const accountDigest = createHash('sha256').update(email).digest('hex');
  request.developer = { keyId, accountEmail: email, scopes };
  request.user = {
    email, role, plan, product: 'api', installationId: 'api-' + accountDigest.slice(0, 32),
    sessionVersion: 'v2', apiKeyId: keyId,
  };

  void recordLastUse(keyId, request.log);
}
