import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { GATEWAY_CAPABILITY_PROFILES } from '../src/gateway/capabilityPolicy.js';

const CREDENTIAL_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_CREDENTIAL_IDS = 100;

async function addGatewayProduct() {
  const { values, positionals } = parseArgs({
    options: { credential: { type: 'string', multiple: true } },
    allowPositionals: true,
  });
  const [product] = positionals;
  const ids = values.credential ?? [];
  if (positionals.length !== 1 || !Object.hasOwn(GATEWAY_CAPABILITY_PROFILES, product) ||
      ids.length > MAX_CREDENTIAL_IDS || ids.some(id => id.length !== 36 || !CREDENTIAL_ID.test(id))) {
    throw new TypeError('Invalid product or credential IDs');
  }

  const { MONGODB_URI, MONGODB_NAME } = process.env;
  if (!MONGODB_URI || !MONGODB_NAME) throw new TypeError('Explicit MongoDB URI and database required');

  const filter = { owner: 'platform', kind: 'provider_api_key', state: 'active' };
  if (ids.length > 0) filter.credential_id = { $in: [...new Set(ids)] };

  const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  try {
    const result = await client.db(MONGODB_NAME).collection('credentials').updateMany(
      filter,
      { $addToSet: { 'scope.products': product } },
      { writeConcern: { w: 'majority' } },
    );
    if (!result.acknowledged) throw new Error('Gateway credential update was not acknowledged');
    return result.modifiedCount;
  } finally {
    await client.close();
  }
}

try {
  console.info(String(await addGatewayProduct()));
} catch {
  console.error('Gateway product update failed. Check MongoDB configuration and usage: add-gateway-product.js <product> [--credential <id>]...');
  process.exitCode = 1;
}
