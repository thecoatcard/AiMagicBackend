import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../../src/db/config.js', () => ({ getPersistentConfig: db.read, compareAndSetFallbackModels: vi.fn() }));
import { loadModelConfigFromDb } from '../../src/redis/modelConfig.js';

const uri = process.env.TEST_FALLBACK_CONFIG_REDIS_URL;

it.skipIf(!uri)('keeps the newest revision and image settings when an older replica reloads', async () => {
  const url = new URL(uri);
  if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error('Use a disposable loopback Redis fixture');
  }
  const client = new Redis(uri, { keyPrefix: 'fixture:' + randomUUID() + ':', lazyConnect: true, retryStrategy: () => null });
  await client.connect();
  try {
    db.read.mockImplementation(async id => id === 'models'
      ? { revision: 9, fallback_models: ['first', 'second'], disabled_models: ['first'] }
      : { image_models: ['image'] });
    await expect(loadModelConfigFromDb(client)).resolves.toBe(true);
    db.read.mockImplementation(async id => id === 'models'
      ? { revision: 8, fallback_models: ['first'], disabled_models: [] } : null);
    await expect(loadModelConfigFromDb(client)).resolves.toBe(true);
    expect(await client.hgetall('model:config')).toEqual({
      fallback_revision: '9', fallback_models: '["first","second"]', disabled_models: '["first"]', image_models: '["image"]',
    });
  } finally {
    try { await client.del('model:config'); } finally { client.disconnect(); }
  }
});
