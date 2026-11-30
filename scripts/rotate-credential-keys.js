import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { getCredentialKeyProvider } from '../src/credentials/keyProvider.js';
import { rotateCredentialWrappingKeys } from '../src/db/credentials.js';

let client;
try {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      database: { type: 'string' },
      apply: { type: 'boolean', default: false },
    },
  });
  if (!values.from || !values.database || values.database !== process.env.MONGODB_NAME || !process.env.MONGODB_URI) {
    throw new TypeError('Supply --from and --database matching explicitly configured MONGODB_NAME and MONGODB_URI');
  }

  const keyProvider = getCredentialKeyProvider();
  client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const summary = await rotateCredentialWrappingKeys(client.db(values.database), {
    fromKeyId: values.from,
    keyProvider,
    apply: values.apply,
  });
  console.info(JSON.stringify({ mode: values.apply ? 'apply' : 'dry-run', ...summary }));
  if (values.apply && summary.remaining > 0) process.exitCode = 1;
} catch {
  console.error('Credential rotation failed. Check the source key ID, host keyring, or MongoDB connectivity. Use --from <key-id> --database <configured-db> [--apply].');
  process.exitCode = 1;
} finally {
  await client?.close();
}
