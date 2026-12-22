import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ redis: null, read: vi.fn(), commit:vi.fn() }));
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => state.redis }));
vi.mock('../../src/db/config.js', () => ({
  getPersistentConfig: state.read,
  commitSystemConfigDelta: state.commit,
  initializeSystemConfig: vi.fn(),
}));
import { getAllSystemConfig, loadSystemConfigFromDb, getSystemConfigCached, clearSystemConfigCache, setDecisionRoutingSetting, DECISION_ROUTING_SETTING } from '../../src/redis/systemConfig.js';

const fixture = process.env.TEST_SYSTEM_CONFIG_REDIS_URL;
describe.skipIf(!fixture)('settings projection with disposable Redis', () => {
  beforeAll(async () => {
    const url = new URL(fixture);
    if (url.protocol !== 'redis:' || url.hostname !== '127.0.0.1' || !url.port) {
      throw new Error('Use an explicit loopback Redis test fixture');
    }
    state.redis = new Redis(fixture, {
      keyPrefix: 'fixture:' + randomUUID() + ':',
      lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null,
    });
    await state.redis.connect();
    await state.redis.ping();
  });

  afterAll(async () => {
    if (!state.redis) return;
    try { await state.redis.del('system:config', '{system:config}:staging'); }
    finally { state.redis.disconnect(); }
  });

  it('restores code defaults for removed overrides on both populated and fresh Redis', async () => {
    await state.redis.del('system:config', '{system:config}:staging');
    const committed = { _id: 'system', revision: 7, default_per_min: '75' };
    state.read.mockResolvedValueOnce(committed);
    await state.redis.hset('system:config', '__revision', '6', 'maintenance_mode', '1',
      'generation_enabled', '0', 'default_per_min', '20');
    await expect(loadSystemConfigFromDb()).resolves.toBe(true);
    const recovered = await getAllSystemConfig();
    expect(await state.redis.hget('system:config', 'maintenance_mode')).toBe(null);
    expect(await state.redis.hget('system:config', 'generation_enabled')).toBe(null);
    expect(recovered).toMatchObject({ maintenance_mode: '0', generation_enabled: '1', default_per_min: '75' });

    await state.redis.del('system:config', '{system:config}:staging');
    state.read.mockResolvedValueOnce(committed);
    await expect(loadSystemConfigFromDb()).resolves.toBe(true);
    expect(await getAllSystemConfig()).toEqual(recovered);
    await state.redis.del('system:config', '{system:config}:staging');
  });

  it('replaces the legacy hash and refuses an older or repeated snapshot arriving later', async () => {
    await state.redis.hset('system:config', 'obsolete_field', 'old', 'generation_enabled', '1');
    state.read.mockResolvedValueOnce({ _id: 'system', revision: 5, generation_enabled: '0', maintenance_mode: '1' });
    await expect(loadSystemConfigFromDb()).resolves.toBe(true);
    state.read.mockResolvedValueOnce({ _id: 'system', revision: 4, generation_enabled: '1' });
    await expect(loadSystemConfigFromDb()).resolves.toBe(true);
    state.read.mockResolvedValueOnce({ _id: 'system', revision: 5, generation_enabled: '1' });
    await expect(loadSystemConfigFromDb()).resolves.toBe(true);

    expect(await state.redis.hgetall('system:config')).toEqual({
      __revision: '5', generation_enabled: '0', maintenance_mode: '1',
    });
    expect(await state.redis.exists('{system:config}:staging')).toBe(0);
    const visible = await getAllSystemConfig();
    expect(visible).not.toHaveProperty('__revision');
    expect(visible).toMatchObject({ generation_enabled: '0', maintenance_mode: '1' });
  });
  it('publishes a Decision setting revision, refuses old snapshot recovery, and defaults only from a verified projection',async()=>{
    const key=DECISION_ROUTING_SETTING;
    await state.redis.del('system:config','{system:config}:staging');clearSystemConfigCache();
    await expect(getSystemConfigCached(key)).rejects.toMatchObject({code:'SYSTEM_CONFIG_UNAVAILABLE'});
    state.read.mockResolvedValueOnce({_id:'system',revision:20,maintenance_mode:'0'});
    await loadSystemConfigFromDb();
    expect(await getSystemConfigCached(key)).toBe('1');
    state.commit.mockResolvedValueOnce({_id:'system',revision:21,maintenance_mode:'0',[key]:'0'});
    await setDecisionRoutingSetting(false);
    expect(await getSystemConfigCached(key)).toBe('0');
    expect(await state.redis.hgetall('system:config')).toMatchObject({__revision:'21',[key]:'0'});
    state.read.mockResolvedValueOnce({_id:'system',revision:20,[key]:'1'});
    await loadSystemConfigFromDb();
    expect(await getSystemConfigCached(key)).toBe('0');
    // Simulate a lost/empty projection. Runtime must not silently default on.
    await state.redis.del('system:config');clearSystemConfigCache();
    await expect(getSystemConfigCached(key)).rejects.toMatchObject({code:'SYSTEM_CONFIG_UNAVAILABLE'});
    state.read.mockResolvedValueOnce({_id:'system',revision:21,[key]:'0'});
    await loadSystemConfigFromDb();
    expect(await getSystemConfigCached(key)).toBe('0');
  });

});
