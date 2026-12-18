// Clears provider API keys and model config from MongoDB and every configured Redis, so fresh keys
// from GEMINI_KEYS are seeded on the next backend start.
//
//   node reset-keys-and-models.mjs                  dry run: only counts what would be removed
//   node reset-keys-and-models.mjs --apply          really removes it
//   node reset-keys-and-models.mjs --apply --backup ./credentials-backup.json
//
// Removed from MongoDB: credentials (owner=platform, kind=provider_api_key), api_keys (legacy pool),
// config document "models". Removed from Redis: gemini_keys*, gemini_creds*, model:config, model_health*,
// model_health_bucket*. Users, sessions, usage, quota and every other key are not touched.
// Needs MONGODB_URI, MONGODB_NAME and REDIS_URL / REDIS_URLS (or a local .env).
import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import Redis from 'ioredis';
import { MongoClient } from 'mongodb';

const { values } = parseArgs({ options: { apply: { type: 'boolean', default: false }, backup: { type: 'string' } } });

const REDIS_EXACT = [
  'gemini_keys', 'gemini_keys_cooldown', 'gemini_key_stats', 'gemini_key_reverse',
  'gemini_creds', 'gemini_creds_cooldown', 'gemini_creds_stats', 'gemini_creds_reverse',
  'model:config',
];
const REDIS_PREFIXES = ['model_health:*', 'model_health_bucket:*'];

const redisUrls = [
  process.env.REDIS_URL || '',
  ...(process.env.REDIS_URLS || '').split(',').map(u => u.trim()),
  ...Object.keys(process.env).filter(k => k.startsWith('REDIS_URL_')).map(k => process.env[k]),
].filter(Boolean);

if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI is not set.');
  process.exit(1);
}
console.log(values.apply ? 'MODE: APPLY (deleting)' : 'MODE: dry run (nothing is deleted, pass --apply)');

const mongo = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
let mongoSucceeded = false;
try {
  await mongo.connect();
  const db = mongo.db(process.env.MONGODB_NAME || 'keymanagement');
  const credentialFilter = { owner: 'platform', kind: 'provider_api_key' };

  const found = {
    credentials: await db.collection('credentials').countDocuments(credentialFilter),
    api_keys: await db.collection('api_keys').countDocuments(),
    'config.models': await db.collection('config').countDocuments({ _id: 'models' }),
  };
  console.log('MongoDB found:', JSON.stringify(found));

  if (values.apply) {
    if (values.backup) {
      // Ciphertext only. It cannot be read without the CREDENTIAL_KMS_* keys.
      const rows = await db.collection('credentials').find(credentialFilter, { projection: { _id: 0 } }).toArray();
      writeFileSync(values.backup, JSON.stringify(rows), { flag: 'wx', mode: 0o600 });
      console.log(`Backup written: ${values.backup} (${rows.length} encrypted records)`);
    }
    const w = { writeConcern: { w: 'majority' } };
    const removed = {
      credentials: (await db.collection('credentials').deleteMany(credentialFilter, w)).deletedCount,
      api_keys: (await db.collection('api_keys').deleteMany({}, w)).deletedCount,
      'config.models': (await db.collection('config').deleteOne({ _id: 'models' }, w)).deletedCount,
    };
    console.log('MongoDB removed:', JSON.stringify(removed));
  }
  mongoSucceeded = true;
} catch (err) {
  console.error('MongoDB failed:', err?.message || err);
  process.exitCode = 1;
} finally {
  await mongo.close();
}

// An apply can be partially complete in MongoDB. Never widen the reset to Redis
// if that phase (including a requested backup) did not finish successfully.
if (values.apply && !mongoSucceeded) console.error('Redis reset skipped because the MongoDB phase failed.');
for (const [index, url] of (values.apply && !mongoSucceeded ? [] : redisUrls).entries()) {
  const redis = new Redis(url, { lazyConnect: true, connectTimeout: 8000, maxRetriesPerRequest: 1, retryStrategy: () => null });
  redis.on('error', () => {});
  try {
    await redis.connect();
    const keys = new Set();
    for (const name of REDIS_EXACT) if (await redis.exists(name)) keys.add(name);
    for (const pattern of REDIS_PREFIXES) {
      let cursor = '0';
      do {
        const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
        cursor = next;
        batch.forEach(k => keys.add(k));
      } while (cursor !== '0');
    }
    if (values.apply && keys.size) await redis.del(...keys);
    console.log(`Redis #${index + 1}: ${values.apply ? 'removed' : 'found'} ${keys.size} keys`);
  } catch (err) {
    console.error(`Redis #${index + 1} failed:`, err?.message || err);
    process.exitCode = 1;
  } finally {
    redis.disconnect();
  }
}
