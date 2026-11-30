import { parseArgs } from 'node:util';
import Redis from 'ioredis';
import { MongoClient } from 'mongodb';
import { config } from '../src/config.js';
import { getCredentialKeyProvider } from '../src/credentials/keyProvider.js';
import { stageLegacyCredentials } from '../src/credentials/stageLegacyCredentials.js';
import { verifyLegacyRedisInventory } from '../src/credentials/verifyLegacyRedisInventory.js';

const READ_OPTIONS = { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 5000 };

let client;
try {
  const { values } = parseArgs({ options: { database: { type: 'string' } } });
  if (!values.database || values.database !== process.env.MONGODB_NAME ||
      !process.env.MONGODB_URI || config.redisUrls.length === 0) {
    throw new TypeError('Explicit MongoDB and Redis fixture targets are required');
  }
  client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  const db = client.db(values.database);
  const staged = await stageLegacyCredentials(db, { keyProvider: getCredentialKeyProvider() });
  const stagedCount = await db.collection('credentials').countDocuments({ state: 'staged' }, READ_OPTIONS);
  const stagedMatches = staged.status === 'ready' && staged.scanned > 0 &&
    staged.pending === 0 && staged.reused === staged.scanned && stagedCount === staged.scanned;

  const instances = [];
  for (const [index, url] of config.redisUrls.entries()) {
    const redis = new Redis(url, {
      lazyConnect: true,
      connectTimeout: 5000,
      commandTimeout: 5000,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    redis.on('error', () => {});
    try {
      await redis.connect();
      const rows = db.collection('api_keys').find({}, {
        ...READ_OPTIONS,
        projection: { _id: 0, key: 1, status: 1, cooldown_until: 1, last_reason: 1 },
      });
      const report = await verifyLegacyRedisInventory(rows, redis);
      instances.push({ instance: index + 1, ...report });
    } catch {
      instances.push({ instance: index + 1, status: 'unavailable' });
    } finally {
      redis.disconnect();
    }
  }
  const ready = stagedMatches && instances.every(instance => instance.status === 'ready');
  console.info(JSON.stringify({ status: ready ? 'ready' : 'blocked', staged, stagedCount, stagedMatches, instances }));
  if (!ready) process.exitCode = 1;
} catch {
  console.error('Credential cutover verification failed. Check the explicit database, Redis targets, and host keyring.');
  process.exitCode = 1;
} finally {
  await client?.close();
}
