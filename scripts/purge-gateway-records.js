import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { purgeExpiredGatewayRecords } from '../src/gateway/purgeExpiredGatewayRecords.js';

let client;
try {
  const { values } = parseArgs({
    options: {
      database: { type: 'string' },
      apply: { type: 'boolean', default: false },
      'page-size': { type: 'string', default: '500' },
      'max-pages': { type: 'string', default: '10' },
      resume: { type: 'string' },
    },
  });
  if (!values.database || values.database !== process.env.MONGODB_NAME || !process.env.MONGODB_URI) {
    throw new TypeError('Explicit MongoDB URI and matching database required');
  }
  client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  const summary = await purgeExpiredGatewayRecords(client.db(values.database), {
    apply: values.apply,
    pageSize: Number(values['page-size']),
    maxPages: Number(values['max-pages']),
    resume: values.resume,
  });
  console.info(JSON.stringify(summary));
} catch {
  console.error('Gateway purge failed. Check MongoDB and --database <configured-db> [--apply] [--page-size <n>] [--max-pages <n>]. Applying Live session retention requires a transaction-capable MongoDB deployment.');
  process.exitCode = 1;
} finally {
  await client?.close();
}
