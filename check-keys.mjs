// Lists the provider API keys stored in MongoDB and, with --test, checks each one against Google.
//
//   node check-keys.mjs            list only (no decrypt, no network to Google)
//   node check-keys.mjs --test     decrypt each key and send one tiny request to Google
//   node check-keys.mjs --test --model gemini-2.5-flash
//
// Needs MONGODB_URI, MONGODB_NAME and CREDENTIAL_KMS_* in the environment (or a local .env).
// Keys are never printed in full: only the last 4 characters. Nothing is written to the database.
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { decryptCredentialMaterial } from './src/credentials/envelope.js';
import { createEnvironmentKeyRing } from './src/credentials/environmentKeyProvider.js';

const { values } = parseArgs({
  options: { test: { type: 'boolean', default: false }, model: { type: 'string', default: 'gemini-2.5-flash' } },
});

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_NAME || 'keymanagement';
if (!uri) {
  console.error('MONGODB_URI is not set.');
  process.exit(1);
}

async function probe(key, model) {
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 16 } }),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) return 'WORKING';
    const body = await res.json().catch(() => ({}));
    const msg = String(body?.error?.message || '').replaceAll(key, '<key>').slice(0, 60);
    if (res.status === 403 && /leaked/i.test(msg)) return 'LEAKED';
    if (res.status === 400 && /not valid/i.test(msg)) return 'INVALID';
    if (res.status === 429) return 'RATE_LIMITED (key is valid)';
    return `HTTP ${res.status} ${msg}`;
  } catch (err) {
    return `ERROR ${err?.name || 'unknown'}`;
  }
}

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
try {
  await client.connect();
  const db = client.db(dbName);
  const rows = await db.collection('credentials')
    .find({ kind: 'provider_api_key' }, { projection: { _id: 0 } })
    .sort({ created_at: 1 })
    .toArray();

  let keyRing = null;
  if (values.test) {
    keyRing = createEnvironmentKeyRing({
      activeKeyId: process.env.CREDENTIAL_KMS_ACTIVE_KEY_ID,
      activeBase64Key: process.env.CREDENTIAL_KMS_ACTIVE_KEY_BASE64,
      previousKeysJson: process.env.CREDENTIAL_KMS_PREVIOUS_KEYS_JSON || '{}',
    });
  }

  const results = [];
  const queue = [...rows.entries()];
  async function worker() {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [index, row] = next;
      let check = '-';
      let tail = '????';
      if (keyRing) {
        try {
          const key = await decryptCredentialMaterial(row, keyRing);
          tail = key.slice(-4);
          check = await probe(key, values.model);
        } catch (err) {
          check = `DECRYPT_FAILED ${err?.code || ''}`.trim();
        }
      }
      results[index] = { row, tail, check };
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));

  console.log(`Database: ${dbName}   provider keys in "credentials": ${rows.length}`);
  console.log('');
  console.log(['#', 'id', 'owner', 'state', 'quar', 'legacy', 'products', 'key', 'check'].join('\t'));
  rows.forEach((row, i) => {
    const r = results[i];
    console.log([
      i + 1,
      String(row.credential_id).slice(0, 8),
      row.owner,
      row.state,
      row.quarantined ? 'yes' : '',
      row.legacy_state?.status || '',
      (row.scope?.products || []).join(',') || 'NONE',
      r.tail === '????' && !values.test ? '' : `...${r.tail}`,
      r.check,
    ].join('\t'));
  });

  const count = (items, pick) => items.reduce((acc, item) => {
    const k = pick(item) || '(none)';
    acc[k] = (acc[k] || 0) + 1;
    return acc;
  }, {});
  console.log('');
  console.log('By state:      ', JSON.stringify(count(rows, r => r.state)));
  console.log('Quarantined:   ', rows.filter(r => r.quarantined).length);
  console.log('Without scope: ', rows.filter(r => !r.scope?.products?.length).length, '(gateway cannot use these)');
  if (values.test) console.log('Google check:  ', JSON.stringify(count(results, r => r.check)));

  const legacy = await db.collection('api_keys').countDocuments();
  console.log(`Legacy "api_keys" collection: ${legacy} documents`);
} catch (err) {
  console.error('Failed:', err?.message || err);
  process.exitCode = 1;
} finally {
  await client.close();
}
