import { createHash } from 'node:crypto';
import { getDb } from '../db/client.js';

const ID = 'application_primary';
const WRITE = { writeConcern: { w: 'majority' }, timeoutMS: 5000 };
const READ = { readConcern: { level: 'majority' }, readPreference: 'primary', timeoutMS: 5000 };

export function redisPrimaryIdentity(value) {
  if (typeof value !== 'string' || !value) throw new Error('Redis primary URL is required');
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('Invalid Redis primary URL'); }
  const db = parsed.searchParams.get('db') ?? (parsed.pathname.slice(1) || '0');
  if (!['redis:', 'rediss:'].includes(parsed.protocol) || !parsed.hostname || !/^\d{1,8}$/.test(db)) {
    throw new Error('Invalid Redis primary URL');
  }
  // Password and username changes do not create a new datastore.
  const scope = [parsed.hostname.toLowerCase(), Number(parsed.port || 6379), Number(db)];
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

export async function ensureSharedRedisPrimary(url, { db } = {}) {
  const fingerprint = redisPrimaryIdentity(url);
  const topology = (db ?? await getDb()).collection('redis_authority');
  const ready = await topology.findOne({ _id: ID }, READ);
  if (ready?.fingerprint === fingerprint) return true;
  if (ready) throw new Error('Redis primary differs from the shared Mongo authority; use a coordinated cutover');
  try {
    const inserted = await topology.insertOne({ _id: ID, fingerprint, established_at: new Date() }, WRITE);
    if (!inserted.acknowledged) throw new Error('Redis authority was not acknowledged');
    return true;
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const winner = await topology.findOne({ _id: ID }, READ);
    if (winner?.fingerprint === fingerprint) return true;
    throw new Error('Redis primary differs from the shared Mongo authority; use a coordinated cutover');
  }
}
