import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockRedis } from '../helpers/mocks.js';

const mockRedis = createMockRedis();
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => mockRedis }));
vi.mock('../../src/config/plans.js', () => ({
  PLANS: { free: { daily_requests: 5 }, premium: { daily_requests: 500 } },
  getDailyLimit: vi.fn((plan) => plan === 'premium' ? 500 : 5),
}));
vi.mock('../../src/db/config.js', () => ({
  commitSystemConfigDelta: vi.fn(async delta => ({ ...delta, revision: 1 })),
  initializeSystemConfig: vi.fn(async defaults => ({ ...defaults, revision: 0 })),
  getPersistentConfig: vi.fn().mockResolvedValue(null),
}));

import {
  getSystemConfig, getAllSystemConfig, setSystemConfig,
  isMaintenanceMode, isGenerationEnabled, isRegistrationEnabled,
  getDefaultPerMin, getMaxSessionsUser, getMaxSessionsAdmin,
  getPlanDailyLimit, recordFailureRateTick, getFailureRateCount,
  getSystemConfigCached, clearSystemConfigCache, loadSystemConfigFromDb, seedPlanLimitsToRedis,
} from '../../src/redis/systemConfig.js';

import { commitSystemConfigDelta, getPersistentConfig, initializeSystemConfig } from '../../src/db/config.js';

describe('getSystemConfig()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return value from Redis', async () => {
    mockRedis.hget.mockResolvedValue('1');
    expect(await getSystemConfig('maintenance_mode')).toBe('1');
  });

  it('should return default when Redis has no value', async () => {
    mockRedis.hget.mockResolvedValue(null);
    expect(await getSystemConfig('maintenance_mode')).toBe('0');
  });
});

describe('getAllSystemConfig()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should merge defaults with stored values', async () => {
    mockRedis.hgetall.mockResolvedValue({ maintenance_mode: '1', __revision: '4' });
    const config = await getAllSystemConfig();
    expect(config.maintenance_mode).toBe('1');
    expect(config.generation_enabled).toBe('1'); // default
    expect(config).not.toHaveProperty('__revision');
  });
});

describe('setSystemConfig()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('projects only after MongoDB acknowledges the exact settings snapshot', async () => {
    let commit;
    commitSystemConfigDelta.mockImplementationOnce(() => new Promise(resolve => { commit = resolve; }));
    mockRedis.eval.mockResolvedValueOnce(1);
    const save = setSystemConfig({ maintenance_mode: '1' });
    expect(mockRedis.eval).not.toHaveBeenCalled();
    commit({ _id: 'system', revision: 52, maintenance_mode: '1', generation_enabled: '0' });
    await save;
    expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 2,
      'system:config', '{system:config}:staging', '52', 'maintenance_mode', '1', 'generation_enabled', '0');
  });

  it('does not publish an unconfirmed durable write', async () => {
    commitSystemConfigDelta.mockRejectedValueOnce(new Error('fixture Mongo unavailable'));
    await expect(setSystemConfig({ maintenance_mode: '1' })).rejects.toMatchObject({
      statusCode: 503, code: 'SYSTEM_CONFIG_SAVE_UNCONFIRMED',
    });
    expect(mockRedis.eval).not.toHaveBeenCalled();
  });

  it('reports a saved revision awaiting publication and can reconcile the same revision', async () => {
    const saved = { _id: 'system', revision: 8, generation_enabled: '0' };
    commitSystemConfigDelta.mockResolvedValueOnce(saved);
    mockRedis.eval.mockRejectedValueOnce(new Error('fixture Redis unavailable')).mockResolvedValueOnce(1);
    await expect(setSystemConfig({ generation_enabled: '0' })).rejects.toMatchObject({
      statusCode: 503, code: 'SYSTEM_CONFIG_PUBLISH_PENDING',
    });
    getPersistentConfig.mockResolvedValueOnce(saved);
    await expect(loadSystemConfigFromDb()).resolves.toBe(true);
    expect(mockRedis.eval.mock.calls.map(args => args.slice(4))).toEqual([
      ['8', 'generation_enabled', '0'], ['8', 'generation_enabled', '0'],
    ]);
    expect(commitSystemConfigDelta).toHaveBeenCalledOnce();
  });

  it('publishes an existing canonical snapshot instead of overwriting it at boot', async () => {
    initializeSystemConfig.mockResolvedValueOnce({ revision: 9, plan_limit_free: '77' });
    mockRedis.eval.mockResolvedValueOnce(1);
    await seedPlanLimitsToRedis();
    expect(initializeSystemConfig).toHaveBeenCalledWith(expect.objectContaining({ plan_limit_free: '5' }));
    expect(mockRedis.eval.mock.calls[0].slice(4)).toEqual(['9', 'plan_limit_free', '77']);
  });
});

describe('isMaintenanceMode()', () => {
  beforeEach(() => { vi.clearAllMocks(); clearSystemConfigCache(); });

  it('should return true when value is 1', async () => {
    mockRedis.hget.mockResolvedValue('1');
    expect(await isMaintenanceMode()).toBe(true);
  });

  it('should return false when value is 0', async () => {
    mockRedis.hget.mockResolvedValue('0');
    expect(await isMaintenanceMode()).toBe(false);
  });
});

describe('isGenerationEnabled()', () => {
  beforeEach(() => { vi.clearAllMocks(); clearSystemConfigCache(); });

  it('should return true when enabled', async () => {
    mockRedis.hget.mockResolvedValue('1');
    expect(await isGenerationEnabled()).toBe(true);
  });
});

describe('isRegistrationEnabled()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return false when disabled', async () => {
    mockRedis.hget.mockResolvedValue('0');
    expect(await isRegistrationEnabled()).toBe(false);
  });
});

describe('getDefaultPerMin()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return parsed integer', async () => {
    mockRedis.hget.mockResolvedValue('120');
    expect(await getDefaultPerMin()).toBe(120);
  });

  it('should return 60 as fallback', async () => {
    mockRedis.hget.mockResolvedValue(null);
    expect(await getDefaultPerMin()).toBe(60);
  });
});

describe('getMaxSessionsUser()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return default of 1', async () => {
    mockRedis.hget.mockResolvedValue(null);
    expect(await getMaxSessionsUser()).toBe(1);
  });
});

describe('getMaxSessionsAdmin()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return default of 3', async () => {
    mockRedis.hget.mockResolvedValue(null);
    expect(await getMaxSessionsAdmin()).toBe(3);
  });
});

describe('recordFailureRateTick()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should increment bucket and set expiry', async () => {
    await recordFailureRateTick();
    expect(mockRedis.incr).toHaveBeenCalled();
    expect(mockRedis.expire).toHaveBeenCalled();
  });
});

describe('getFailureRateCount()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should sum counts across buckets', async () => {
    mockRedis.mget.mockResolvedValue(['3', '5', null, '2', '1']);
    const count = await getFailureRateCount(5);
    expect(count).toBe(11);
  });

  it('should return 0 for empty buckets', async () => {
    mockRedis.mget.mockResolvedValue([null, null]);
    expect(await getFailureRateCount(2)).toBe(0);
  });
});

describe('getSystemConfigCached()', () => {
  beforeEach(() => { vi.clearAllMocks(); clearSystemConfigCache(); });

  it('reads Redis once within 5 seconds', async () => {
    mockRedis.hget.mockResolvedValue('1');
    let t = 1000;
    const now = () => t;
    expect(await getSystemConfigCached('maintenance_mode', { now })).toBe('1');
    t += 4999;
    expect(await getSystemConfigCached('maintenance_mode', { now })).toBe('1');
    expect(mockRedis.hget).toHaveBeenCalledTimes(1);
  });

  it('reads again after 5 seconds', async () => {
    mockRedis.hget.mockResolvedValueOnce('0').mockResolvedValueOnce('1');
    let t = 1000;
    const now = () => t;
    expect(await getSystemConfigCached('maintenance_mode', { now })).toBe('0');
    t += 5000;
    expect(await getSystemConfigCached('maintenance_mode', { now })).toBe('1');
    expect(mockRedis.hget).toHaveBeenCalledTimes(2);
  });

  it('shares one read between concurrent callers', async () => {
    mockRedis.hget.mockResolvedValue('1');
    const [a, b, c] = await Promise.all([
      getSystemConfigCached('generation_enabled'),
      getSystemConfigCached('generation_enabled'),
      getSystemConfigCached('generation_enabled'),
    ]);
    expect([a, b, c]).toEqual(['1', '1', '1']);
    expect(mockRedis.hget).toHaveBeenCalledTimes(1);
  });

  it.each(['maintenance_mode', 'generation_enabled', 'developer_api_enabled', 'developer_api_public',
    'developer_api_hourly_tokens_enabled'])('reports unavailable when a fresh %s cannot be read', async key => {
    mockRedis.hget.mockResolvedValueOnce('1').mockRejectedValueOnce(new Error('fixture offline'));
    let t = 1000;
    const now = () => t;
    expect(await getSystemConfigCached(key, { now })).toBe('1');
    t += 5000;
    await expect(getSystemConfigCached(key, { now })).rejects.toMatchObject({
      statusCode: 503, code: 'SYSTEM_CONFIG_UNAVAILABLE',
    });
  });

  it('bounds stale preferences and never extends their lifetime on failed refresh', async () => {
    mockRedis.hget.mockResolvedValueOnce('10').mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'));
    let t = 1000;
    const now = () => t;
    expect(await getSystemConfigCached('alert_queue_threshold', { now })).toBe('10');
    t += 29999;
    expect(await getSystemConfigCached('alert_queue_threshold', { now })).toBe('10');
    t += 1;
    await expect(getSystemConfigCached('alert_queue_threshold', { now })).rejects.toMatchObject({
      statusCode: 503, code: 'SYSTEM_CONFIG_UNAVAILABLE',
    });
  });

  it('does not publish a superseded successful read after an admin write', async () => {
    let finish;
    mockRedis.hget.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = getSystemConfigCached('generation_enabled');
    const checked = expect(pending).rejects.toMatchObject({ code: 'SYSTEM_CONFIG_UNAVAILABLE' });
    await setSystemConfig({ generation_enabled: '0' });
    finish('1');
    await checked;
    mockRedis.hget.mockResolvedValueOnce('0');
    expect(await getSystemConfigCached('generation_enabled')).toBe('0');
  });

  it('rethrows when Redis fails with no known value, and retries next call', async () => {
    mockRedis.hget.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce('1');
    await expect(getSystemConfigCached('maintenance_mode')).rejects.toMatchObject({ code: 'SYSTEM_CONFIG_UNAVAILABLE' });
    expect(await getSystemConfigCached('maintenance_mode')).toBe('1');
    expect(mockRedis.hget).toHaveBeenCalledTimes(2);
  });

  it('setSystemConfig makes the new maintenance value visible at once', async () => {
    mockRedis.hget.mockResolvedValue('0');
    expect(await isMaintenanceMode()).toBe(false);
    mockRedis.hset.mockResolvedValue(1);
    await setSystemConfig({ maintenance_mode: '1' });
    mockRedis.hget.mockResolvedValue('1');
    expect(await isMaintenanceMode()).toBe(true);
  });
});
