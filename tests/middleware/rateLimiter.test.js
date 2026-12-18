import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockRedis, createMockReply, createMockRequest } from '../helpers/mocks.js';

const mockRedis = createMockRedis();
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => mockRedis }));
vi.mock('../../src/db/users.js', () => ({
  getUser: vi.fn(),
}));
vi.mock('../../src/db/legacyUsageReceipts.js', () => ({
  chargeLegacyUsage: vi.fn().mockResolvedValue(true),
  stageLegacyUsageRefund: vi.fn(),
  finishLegacyRefund: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/config/plans.js', () => ({
  PLANS: { free: { daily_requests: 5 }, premium: { daily_requests: 500 } },
  getDailyLimit: vi.fn((plan) => plan === 'premium' ? 500 : 5),
}));
vi.mock('../../src/services/notifications.js', () => ({
  notifyQuotaWarning: vi.fn(),
}));
vi.mock('../../src/redis/systemConfig.js', () => ({
  getDefaultPerMin: vi.fn().mockResolvedValue(60),
  getPlanDailyLimit: vi.fn().mockResolvedValue(5),
}));

import { checkUserRateLimit, checkBatchRateLimit, getDailyUsage, refundQuota } from '../../src/middleware/rateLimiter.js';
import { getUser } from '../../src/db/users.js';
import { chargeLegacyUsage, stageLegacyUsageRefund, finishLegacyRefund } from '../../src/db/legacyUsageReceipts.js';

describe('checkUserRateLimit()', () => {
  let request, reply;

  beforeEach(() => {
    vi.clearAllMocks();
    request = createMockRequest({ user: { email: 'user@test.com', role: 'user' } });
    reply = createMockReply();
    getUser.mockResolvedValue({ email: 'user@test.com', plan: 'free', limits: {} });
    mockRedis.get.mockResolvedValue(null);
    mockRedis.eval.mockResolvedValue([1, 60, 1, 86400]); // min=1 OK, day=1 OK
  });

  it('should bypass rate limit for admin users', async () => {
    request.user.role = 'admin';
    await checkUserRateLimit(request, reply);
    expect(reply.status).not.toHaveBeenCalled();
    expect(chargeLegacyUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ email: 'user@test.com', count: 1 }));
  });

  it('should bypass rate limit for owner users', async () => {
    request.user.role = 'owner';
    await checkUserRateLimit(request, reply);
    expect(reply.status).not.toHaveBeenCalled();
  });

  it('should allow request within rate limit', async () => {
    mockRedis.eval.mockResolvedValue([1, 60, 1, 86400]);
    await checkUserRateLimit(request, reply);
    expect(reply.status).not.toHaveBeenCalled();
  });

  it('does not admit provider work when the durable usage write cannot be confirmed', async () => {
    chargeLegacyUsage.mockRejectedValueOnce(new Error('synthetic Mongo outage'));
    await checkUserRateLimit(request, reply);
    expect(reply.status).toHaveBeenCalledWith(503);
    expect(reply._body.code).toBe('USAGE_UNAVAILABLE');
    expect(request.legacyQuotaWindow).not.toHaveProperty('usageReceiptId');
  });

  it('should return 429 when per-minute limit exceeded', async () => {
    mockRedis.eval.mockResolvedValueOnce([-1, 45, 0, 0]);
    await checkUserRateLimit(request, reply);
    expect(reply.status).toHaveBeenCalledWith(429);
    expect(reply._body.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it('should return 429 when daily limit exceeded', async () => {
    mockRedis.eval.mockResolvedValueOnce([1, 60, -1, 3600]); // min OK, daily exceeded
    await checkUserRateLimit(request, reply);
    expect(reply.status).toHaveBeenCalledWith(429);
    expect(reply._body.code).toBe('DAILY_LIMIT_EXCEEDED');
    // Single eval call with both keys and limits
    expect(mockRedis.eval).toHaveBeenCalledTimes(1);
  });
});

describe('checkBatchRateLimit()', () => {
  let request, reply;

  beforeEach(() => {
    vi.clearAllMocks();
    request = createMockRequest({
      user: { email: 'user@test.com', role: 'user' },
      body: { prompts: ['a', 'b', 'c'] },
    });
    reply = createMockReply();
    getUser.mockResolvedValue({ email: 'user@test.com', plan: 'free', limits: {} });
    mockRedis.get.mockResolvedValue(null);
    mockRedis.eval.mockResolvedValue([3, 60, 3, 86400]); // batch of 3 OK
  });

  it('should bypass for admin and count batch prompts', async () => {
    request.user.role = 'admin';
    await checkBatchRateLimit(request, reply);
    expect(chargeLegacyUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ email: 'user@test.com', count: 3 }));
  });

  it('should return 429 when batch exceeds per-minute limit', async () => {
    mockRedis.eval.mockResolvedValueOnce([-1, 30, 0, 0]);
    await checkBatchRateLimit(request, reply);
    expect(reply.status).toHaveBeenCalledWith(429);
  });

  it('should roll back the minute counter when the daily batch limit rejects', async () => {
    // Combined script returns [minCount, minTtl, dayCount, dayTtl]
    // daily exceeded → min count was incremented then rolled back inside Lua
    mockRedis.eval.mockResolvedValueOnce([3, 60, -1, 3600]);

    await checkBatchRateLimit(request, reply);

    expect(reply.status).toHaveBeenCalledWith(429);
    // Single eval call — rollback happens inside the Lua script
    expect(mockRedis.eval).toHaveBeenCalledTimes(1);
  });
});

describe('refundQuota window receipts', () => {
  beforeEach(() => vi.clearAllMocks());

  it('passes the exact original minute and day markers to the refund', async () => {
    const request = createMockRequest({ user: { email: 'fixture@example.test', role: 'user' } });
    mockRedis.get.mockResolvedValue(null);
    mockRedis.eval.mockResolvedValueOnce([1, 60, 1, 86399, 'old-minute', 'old-day']);
    await checkUserRateLimit(request, createMockReply());
    const id = request.legacyQuotaWindow.usageReceiptId;
    stageLegacyUsageRefund.mockResolvedValueOnce({
      _id: id, account_email: request.user.email, count: 1, window: { minuteWindow: 'old-minute', dailyWindow: 'old-day' },
    });
    mockRedis.eval.mockResolvedValueOnce('credited');
    await refundQuota(request.user.email, 1, request.legacyQuotaWindow);
    expect(mockRedis.eval).toHaveBeenLastCalledWith(expect.any(String), 5,
      'rate:fixture@example.test:min', 'rate:fixture@example.test:day',
      'rate:fixture@example.test:min:window', 'rate:fixture@example.test:day:window',
      'batch:credit:' + id, 'old-minute', 'old-day', 1);
    expect(finishLegacyRefund).toHaveBeenCalledWith(id, 'credited');
  });

  it('does not alter Redis without a proven window', async () => {
    await refundQuota('staff@example.test', 1);
    expect(mockRedis.eval).not.toHaveBeenCalled();
    expect(stageLegacyUsageRefund).not.toHaveBeenCalled();
  });
});

describe('getDailyUsage()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return usage count and reset time', async () => {
    mockRedis.get.mockResolvedValue('42');
    mockRedis.ttl.mockResolvedValue(3600);
    const result = await getDailyUsage('user@test.com');
    expect(result.used).toBe(42);
    expect(result.reset_in_seconds).toBe(3600);
  });

  it('returns a real zero and no reset time when the window key is missing', async () => {
    mockRedis.get.mockResolvedValue(null);
    mockRedis.ttl.mockResolvedValue(-2);
    const result = await getDailyUsage('user@test.com');
    expect(result.used).toBe(0);
    expect(result.reset_in_seconds).toBeNull();
  });

  it('keeps a genuine zero-second expiring window and never invents expiry for a persistent key', async () => {
    mockRedis.get.mockResolvedValue('0');
    mockRedis.ttl.mockResolvedValueOnce(0).mockResolvedValueOnce(-1);
    expect(await getDailyUsage('user@test.com')).toEqual({ used:0, reset_in_seconds:0 });
    expect(await getDailyUsage('user@test.com')).toEqual({ used:0, reset_in_seconds:null });
  });
});
