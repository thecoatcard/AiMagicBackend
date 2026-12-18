import { getDb } from '../db/client.js';

// Match BullMQ's wait-list and paused metadata without loading job data or options.
export const BATCH_AGE_SCAN_LIMIT = 200;
export const LARGE_BATCH_JOBS = 20;
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const NAME = new RegExp('^batch-(' + UUID + ')-(0|[1-9][0-9]?)$');

const READ_WAITING_FIELDS = `
local cap = tonumber(ARGV[1])
if redis.call('HEXISTS', KEYS[2], 'paused') ~= 0 then return {'paused'} end
if redis.call('ZCARD', KEYS[3]) ~= 0 then return {'priority_not_sampled'} end
local count = redis.call('LLEN', KEYS[1])
if count > cap then return {'limit'} end
local ids = redis.call('LRANGE', KEYS[1], 0, cap - 1)
local out = {'ok'}
for i, id in ipairs(ids) do
  if #id ~= 36 or not string.match(id, '^[a-f0-9-]+$') then return {'unknown_waiting_job'} end
  local key = ARGV[2] .. id
  local values = redis.call('HMGET', key, 'name', 'timestamp')
  if not values[1] or not values[2] or #values[1] > 64 or #values[2] > 16 then return {'unknown_waiting_job'} end
  table.insert(out, values)
end
return out
`;

export async function readWaitingBatchFields(queue) {
  const redis = await queue.client;
  const reply = await redis.eval(READ_WAITING_FIELDS, 3, queue.toKey('wait'),
    queue.toKey('meta'), queue.toKey('prioritized'), BATCH_AGE_SCAN_LIMIT, queue.toKey(''));
  if (!Array.isArray(reply) || reply[0] !== 'ok' || reply.length > BATCH_AGE_SCAN_LIMIT + 1) return null;
  return reply.slice(1);
}

async function readTotals(ids) {
  const db = await getDb();
  return db.collection('batches').find({ batch_id: { $in: ids } }, {
    projection: { _id: 0, batch_id: 1, total: 1 }, maxTimeMS: 750,
  }).limit(ids.length + 1).toArray();
}

export async function readBatchAgingSnapshot(queue, {
  now = Date.now, readWaiting = readWaitingBatchFields, batchTotals = readTotals,
} = {}) {
  const entries = await readWaiting(queue);
  const observedAt = now();
  if (!Array.isArray(entries) || entries.length < 30 || entries.length > BATCH_AGE_SCAN_LIMIT) return null;
  const parsed = [], seenJobs = new Set(), ids = new Set();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || seenJobs.has(entry[0]) ||
        typeof entry[1] !== 'string' || !/^\d{1,16}$/.test(entry[1])) return null;
    const match = NAME.exec(entry[0]);
    const timestamp = Number(entry[1]);
    if (!match || !Number.isSafeInteger(timestamp) || timestamp < 1 || timestamp > observedAt) return null;
    parsed.push({ id: match[1], index: Number(match[2]), age: observedAt - timestamp });
    seenJobs.add(entry[0]);
    ids.add(match[1]);
  }
  const totals = new Map();
  const projected = await batchTotals([...ids]);
  if (!Array.isArray(projected)) return null;
  for (const row of projected) {
    if (!ids.has(row?.batch_id) || !Number.isInteger(row.total) || row.total < 1 || row.total > 100 || totals.has(row.batch_id)) return null;
    totals.set(row.batch_id, row.total);
  }
  if (totals.size !== ids.size) return null;
  let oldestLargeJobMs = 0, oldestShortJobMs = 0, largeJobsWaiting = 0, shortJobsWaiting = 0;
  for (const job of parsed) {
    const total = totals.get(job.id);
    if (job.index >= total) return null;
    if (total >= LARGE_BATCH_JOBS) {
      largeJobsWaiting++;
      oldestLargeJobMs = Math.max(oldestLargeJobMs, job.age);
    } else {
      shortJobsWaiting++;
      oldestShortJobMs = Math.max(oldestShortJobMs, job.age);
    }
  }
  if (largeJobsWaiting < 1 || shortJobsWaiting < 1) return null;
  return { id: 14, observedAt, samples: parsed.length, stats: { oldestLargeJobMs, oldestShortJobMs, largeJobsWaiting } };
}
