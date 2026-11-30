import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { getCredentialKeyProvider } from '../src/credentials/keyProvider.js';
import { stageLegacyCredentials } from '../src/credentials/stageLegacyCredentials.js';

let client;
try {
  const { values } = parseArgs({
    options: { database: { type: 'string' }, apply: { type: 'boolean', default: false } },
  });
  if (!values.database || values.database !== process.env.MONGODB_NAME || !process.env.MONGODB_URI) {
    throw new TypeError('Explicit MongoDB URI and matching database required');
  }
  const keyProvider = getCredentialKeyProvider();
  client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  const summary = await stageLegacyCredentials(client.db(values.database), { keyProvider, apply: values.apply });
  console.info(JSON.stringify({ mode: values.apply ? 'apply' : 'dry-run', ...summary }));
  if (summary.status !== 'ready') process.exitCode = 1;
} catch {
  console.error('Credential staging failed. Check MongoDB, the host keyring, and --database <configured-db> [--apply].');
  process.exitCode = 1;
} finally {
  await client?.close();
}
