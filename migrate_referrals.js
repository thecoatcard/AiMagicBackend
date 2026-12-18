import { closeDb, getDb } from './src/db/client.js';
import { randomBytes } from 'crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ObjectId } from 'mongodb';
import dotenv from 'dotenv';

const stages = [
  ['referral_code', 'assigned'],
  ['gift_count', 'giftCountsInitialized'],
  ['referral_count', 'referralCountsInitialized'],
];

async function generateUniqueReferralCode(col) {
  for (let i = 0; i < 10; i++) {
    const code = randomBytes(4).toString('hex').toUpperCase();
    if (!await col.findOne({ referral_code: code }, { projection: { _id: 1 } })) return code;
  }
  throw new Error('Could not generate an unused referral code');
}

function parseCheckpoint(resume) {
  if (resume === undefined) return null;
  const match = /^(referral_code|gift_count|referral_count):([a-f0-9]{24})$/i.exec(resume);
  if (!match) throw new TypeError('Invalid referral migration checkpoint');
  return { field: match[1].toLowerCase(), after: new ObjectId(match[2]) };
}

/** Scan by _id so a completed page can be resumed without offset drift. */
export async function migrateReferralFields(col, log = console, { pageSize = 250, resume } = {}) {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) throw new TypeError('Invalid page size');
  const checkpoint = parseCheckpoint(resume);
  const start = checkpoint ? stages.findIndex(([field]) => field === checkpoint.field) : 0;
  const summary = { assigned: 0, giftCountsInitialized: 0, referralCountsInitialized: 0 };

  for (const [index, [field, counter]] of stages.entries()) {
    if (index < start) continue;
    let after = index === start ? checkpoint?.after : null;
    const missing = { [field]: { $exists: false } };
    for (;;) {
      const filter = { ...missing, ...(after && { _id: { $gt: after } }) };
      const page = await col.find(filter, { projection: { _id: 1 } }).sort({ _id: 1 }).limit(pageSize).toArray();
      for (const { _id } of page) {
        const value = field === 'referral_code' ? await generateUniqueReferralCode(col) : 0;
        // Keep the missing-field condition in the write, even after the page read.
        const result = await col.updateOne({ _id, ...missing }, { $set: { [field]: value } });
        summary[counter] += result.modifiedCount;
      }
      if (page.length < pageSize) break;
      after = page.at(-1)._id;
      if (after instanceof ObjectId) log.info('Referral migration checkpoint', { resume: field + ':' + after.toHexString() });
    }
  }

  log.info('Referral migration complete', summary);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { resume: { type: 'string' } } });
    parseCheckpoint(values.resume);
    dotenv.config();
    await migrateReferralFields((await getDb()).collection('users'), console, { resume: values.resume });
  } catch {
    console.error('Referral migration failed. Check the checkpoint and database availability before retrying.');
    process.exitCode = 1;
  } finally {
    try { await closeDb(); }
    catch {
      console.error('Referral migration database connection did not close cleanly.');
      process.exitCode = 1;
    }
  }
}
