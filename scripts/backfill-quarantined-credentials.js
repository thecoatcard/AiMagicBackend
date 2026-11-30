import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { backfillQuarantinedCredentials } from '../src/credentials/backfillQuarantinedCredentials.js';

let client;
try {
  const { values } = parseArgs({
    options: {
      database: { type: 'string' },
      apply: { type: 'boolean', default: false },
      limit: { type: 'string', default: '1000' },
    },
  });
  if (!values.database || values.database !== process.env.MONGODB_NAME || !process.env.MONGODB_URI) {
    throw new TypeError('Explicit MongoDB URI and matching database required');
  }
  client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  const summary = await backfillQuarantinedCredentials(client.db(values.database), {
    apply: values.apply,
    limit: Number(values.limit),
  });
  console.info(JSON.stringify({ mode: values.apply ? 'apply' : 'dry-run', ...summary }));
} catch {
  console.error('Quarantine backfill failed. Check MongoDB and --database <configured-db> [--apply] [--limit <n>].');
  process.exitCode = 1;
} finally {
  await client?.close();
}
