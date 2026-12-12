import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { readFileSync } from 'node:fs';

const noop = async () => {};

vi.mock('../../src/middleware/rateLimiter.js', () => ({
  checkUserRateLimit: noop,
  checkBatchRateLimit: noop,
  refundQuota: vi.fn(async () => {}),
}));
vi.mock('../../src/services/orchestrator.js', () => ({
  runGenerate: vi.fn(async () => ({ httpStatus: 200, text: 'ok' })),
  runEmbed: vi.fn(async () => ({ httpStatus: 200, embeddings: [] })),
  maskKey: (k) => k,
}));
vi.mock('../../src/services/fileParsers.js', () => ({ parseFileToContent: vi.fn() }));
vi.mock('../../src/redis/modelConfig.js', () => ({
  ALL_SUPPORTED_MODELS: [],
  getActiveFallbackModels: vi.fn(async () => []),
}));
vi.mock('../../src/queue/index.js', () => ({ getQueue: vi.fn(() => ({ addBulk: vi.fn(async () => []), add: vi.fn(async () => ({})) })) }));
vi.mock('../../src/db/batches.js', () => ({ createBatch: vi.fn(async () => ({})) }));
vi.mock('../../src/redis/keyPool.js', () => ({}));
vi.mock('../../src/credentials/credentialFailure.js', () => ({}));
vi.mock('../../src/redis/modelHealth.js', () => ({}));
vi.mock('../../src/services/gemini.js', () => ({ streamGenerateContent: vi.fn() }));
vi.mock('../../src/db/logger.js', () => ({ logRequest: vi.fn(), logError: vi.fn() }));
vi.mock('../../src/services/notifications.js', () => ({ notifyAdminNoKeys: vi.fn() }));
vi.mock('../../src/redis/systemConfig.js', () => ({ isGenerationEnabled: async () => true }));
vi.mock('../../src/services/hivemind.js', () => ({}));
vi.mock('../../src/redis/client.js', () => ({ getRedis: vi.fn() }));
vi.mock('../../src/routes/streamCancellation.js', () => ({}));
vi.mock('../../src/metrics/index.js', () => ({}));

const { generateRoutes } = await import('../../src/routes/generate.js');
const { streamRoutes } = await import('../../src/routes/stream.js');
const { batchRoutes } = await import('../../src/routes/batch.js');

const MIB = 1024 * 1024;

async function post(url, body) {
  const app = Fastify({ bodyLimit: MIB });
  await app.register(generateRoutes);
  await app.register(streamRoutes);
  await app.register(batchRoutes);
  const res = await app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });
  await app.close();
  return res.statusCode;
}

describe('JSON body limits', () => {
  it('server default is 1 MiB', () => {
    const src = readFileSync(new URL('../../src/server.js', import.meta.url), 'utf8');
    expect(src).toMatch(/bodyLimit:\s*1024 \* 1024,/);
    expect(src).not.toMatch(/bodyLimit:\s*20 \* 1024 \* 1024/);
  });

  it('/v1/generate accepts a 2 MiB body (base64 attachments)', async () => {
    expect(await post('/v1/generate', { prompt: 'a'.repeat(2 * MIB) })).not.toBe(413);
  });

  it('/v1/generate/stream accepts a 2 MiB body (base64 attachments)', async () => {
    expect(await post('/v1/generate/stream', { prompt: 'a'.repeat(2 * MIB) })).not.toBe(413);
  });

  it('/v1/generate/batch accepts 2 MiB but rejects 6 MiB', async () => {
    expect(await post('/v1/generate/batch', { prompts: ['a'.repeat(2 * MIB)] })).not.toBe(413);
    expect(await post('/v1/generate/batch', { prompts: ['a'.repeat(6 * MIB)] })).toBe(413);
  });

  it('/v1/embeddings uses the 1 MiB default', async () => {
    expect(await post('/v1/embeddings', { text: 'a'.repeat(2 * MIB) })).toBe(413);
  });
});
