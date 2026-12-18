import { Readable } from 'node:stream';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ getConfig: vi.fn(), getBucket: vi.fn() }));
vi.mock('../../src/redis/systemConfig.js', () => ({ getAllSystemConfig: fake.getConfig }));
vi.mock('../../src/db/gridfs.js', () => ({ getToolsBucket: fake.getBucket }));
import { systemRoutes } from '../../src/routes/system.js';

const fileId = '507f1f77bcf86cd799439011';
const jpeg = Buffer.from([255, 216, 255, 224, 0, 1, 255, 217]);
const testBucket = (length, stream) => ({
  find: vi.fn(() => ({ limit: () => ({ next: async () => ({ length, metadata: { type: 'payment_qr' } }) }) })),
  openDownloadStream: vi.fn(stream),
});

it('serves the checked GridFS image with its actual JPEG media type', async () => {
  fake.getConfig.mockResolvedValueOnce({ payment_qr_file_id: fileId });
  const bucket = testBucket(jpeg.length, () => Readable.from([jpeg]));
  fake.getBucket.mockResolvedValueOnce(bucket);
  const app = Fastify();
  try {
    await app.register(systemRoutes);
    const reply = await app.inject('/v1/system/payment-qr');
    expect(reply.statusCode).toBe(200);
    expect(reply.headers['content-type']).toBe('image/jpeg');
    expect(reply.rawPayload).toEqual(jpeg);
  } finally { await app.close(); }
});

it('uses the legacy image when GridFS emits a late read error before the response starts', async () => {
  const root = path.resolve('uploads');
  await mkdir(root, { recursive: true });
  const folder = await mkdtemp(path.join(root, 'qr-test-'));
  const file = path.join(folder, 'fixture.jpg');
  const app = Fastify();
  try {
    await writeFile(file, jpeg);
    fake.getConfig.mockResolvedValueOnce({ payment_qr_file_id: fileId, payment_qr_path: file });
    const bucket = testBucket(jpeg.length, () => Readable.from((async function* () {
      yield jpeg.subarray(0, 2);
      throw new Error('fixture read interrupted');
    })()));
    fake.getBucket.mockResolvedValueOnce(bucket);
    await app.register(systemRoutes);
    const reply = await app.inject('/v1/system/payment-qr');
    expect(reply.statusCode).toBe(200);
    expect(reply.headers['content-type']).toBe('image/jpeg');
    expect(reply.rawPayload).toEqual(jpeg);
  } finally {
    await app.close();
    await unlink(file).catch(() => {});
    await rmdir(folder);
  }
});
