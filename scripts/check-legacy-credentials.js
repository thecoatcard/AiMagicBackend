import 'dotenv/config';
import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { preflightLegacyCredentials } from '../src/credentials/legacyMigrationPreflight.js';

let client;
try {
  const { values } = parseArgs({ options: { database: { type: 'string' } } });
  if (!values.database || values.database !== process.env.MONGODB_NAME || !process.env.MONGODB_URI) {
    throw new TypeError('Supply --database matching MONGODB_NAME and configure MONGODB_URI');
  }

  client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  const rows = client.db(values.database).collection('api_keys')
    .find({}, { projection: { _id: 0, key: 1, status: 1, cooldown_until: 1, last_reason: 1 } });
  const summary = await preflightLegacyCredentials(rows);
  console.info(JSON.stringify(summary));
  if (summary.status !== 'ready') process.exitCode = 1;
} catch {
  console.error('Credential preflight failed. Check MongoDB connectivity and use --database <configured-db>.');
  process.exitCode = 1;
} finally {
  await client?.close();
}
