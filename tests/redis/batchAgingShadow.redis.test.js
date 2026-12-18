import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { expect, it } from 'vitest';
import { readWaitingBatchFields, readBatchAgingSnapshot } from '../../src/gateway/batchAgingShadow.js';

const target = process.env.AIMAGIC_POOL_TEST_REDIS_URL;
const big = '12345678-aaaa-bbbb-cccc-123456789abc';
const small = 'abcdefab-1111-2222-3333-444455556666';

it.skipIf(!target)('reads actual BullMQ still-waiting metadata without job data and excludes priority or paused queues', async () => {
  const url = new URL(target);
  if (url.hostname !== '127.0.0.1' || !url.port) throw new Error('Use only a disposable loopback Redis fixture');
  const redis = new Redis(url.toString(), { maxRetriesPerRequest: 1 });
  const queue = new Queue('batch-aging-fixture', { prefix: 'aimagic-test-' + randomUUID(), connection: redis });
  const now = Date.now();
  try {
    await queue.waitUntilReady();
    const defs = [...Array.from({ length: 20 }, (_, i) => ({ name: 'batch-' + big + '-' + i, timestamp: now - 120000 })),
      ...Array.from({ length: 10 }, (_, i) => ({ name: 'batch-' + small + '-' + i, timestamp: now - 15000 }))];
    await queue.addBulk(defs.map(x => ({ name: x.name, data: { prompt: 'not permitted in the observation' },
      opts: { timestamp: x.timestamp, jobId: randomUUID() } })));
    const fields = await readWaitingBatchFields(queue);
    expect(fields).toHaveLength(30);
    expect(JSON.stringify(fields)).not.toContain('not permitted');
    const snap = await readBatchAgingSnapshot(queue, { now: () => now, batchTotals: async () => [
      { batch_id: big, total: 20 }, { batch_id: small, total: 10 },
    ] });
    expect(snap.stats).toEqual({ oldestLargeJobMs: 120000, oldestShortJobMs: 15000, largeJobsWaiting: 20 });
    await queue.pause();
    expect(await readWaitingBatchFields(queue)).toBeNull();
    await queue.resume();
    await queue.add('priority-fixture', {}, { priority: 1, jobId: randomUUID() });
    expect(await readWaitingBatchFields(queue)).toBeNull();
  } finally {
    await queue.close();
    await redis.quit();
  }
});
