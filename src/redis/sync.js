import Redis from 'ioredis';
import { loadSystemConfigFromDb } from './systemConfig.js';
import { loadModelConfigFromDb } from './modelConfig.js';
import { syncApiKeysWithDb } from './keyPool.js';
import { config } from '../config.js';

/**
 * Warm up a specific Redis instance by syncing state from MongoDB.
 * @param {string} url - Redis connection URL
 */
export async function warmupRedis(url) {
  if (!url) return;
  
  console.info(`[Sync] Warming up Redis: ${url.split('@').pop()}`); // Log only host part for security
  
  const tempClient = new Redis(url, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    connectTimeout: 5000,
  });

  try {
    const results = await Promise.allSettled([
      loadSystemConfigFromDb(tempClient),
      loadModelConfigFromDb(tempClient),
      syncApiKeysWithDb(tempClient),
    ]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    console.info(`[Sync] Warmup complete for ${url.split('@').pop()}`);
  } catch (err) {
    console.error(`[Sync] Failed to warmup ${url.split('@').pop()}:`, err.message);
    throw err;
  } finally {
    await tempClient.quit().catch(() => {});
  }
}

/**
 * Refresh every configured store sequentially to avoid fan-out on MongoDB.
 * Report failed stores only after the remaining ones have been attempted.
 */
export async function syncAllBackups() {
  const urls = config.redisUrls;
  if (!urls || urls.length <= 1) return;

  console.info(`[Sync] Starting background sync for ${urls.length} instances...`);
  
  const failures = [];
  for (const [index, url] of urls.entries()) {
    try {
      await warmupRedis(url);
    } catch {
      // Retain only the position here; the URL can contain credentials.
      failures.push(new Error(`Redis target #${index + 1} did not synchronize`));
    }
  }
  if (failures.length) {
    throw new AggregateError(failures, `Redis synchronization failed for ${failures.length} of ${urls.length} targets`);
  }
}
