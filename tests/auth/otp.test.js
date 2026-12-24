import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockRedis } from '../helpers/mocks.js';

const mockRedis = createMockRedis();
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => mockRedis }));
vi.mock('../../src/config.js', () => ({
  config: { otpTtlMs: 600000 },
}));

// Mock node:crypto.randomInt for deterministic OTP generation.
vi.mock('node:crypto', async () => {
  const actual = await vi.importActual('node:crypto');
  return { ...actual, randomInt: vi.fn().mockReturnValue(123456) };
});

import { createOtpValue, persistOtp, generateOtp, verifyOtp } from '../../src/auth/otp.js';
import { randomInt } from 'node:crypto';

describe('createOtpValue()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return a 6-digit string', () => {
    const otp = createOtpValue();
    expect(otp).toMatch(/^\d{6}$/);
  });

  it('should call randomInt with [100000, 1000000)', () => {
    createOtpValue();
    expect(randomInt).toHaveBeenCalledWith(100000, 1000000);
  });

  it('should not touch Redis', () => {
    createOtpValue();
    expect(mockRedis.set).not.toHaveBeenCalled();
    expect(mockRedis.expire).not.toHaveBeenCalled();
    expect(mockRedis.del).not.toHaveBeenCalled();
  });
});

describe('persistOtp()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should SET the OTP key with EX TTL (seconds)', async () => {
    const before = Date.now();
    const receipt = await persistOtp('User@Test.com', '123456');
    expect(mockRedis.set).toHaveBeenCalledWith('otp:user@test.com', '123456', 'EX', 600);
    expect(receipt.expiresAtMs).toBeGreaterThanOrEqual(before + 600_000);
    expect(receipt.expiresAtMs).toBeLessThanOrEqual(Date.now() + 600_000);
  });

  it('rejects a missing storage acknowledgment before touching the attempts window', async () => {
    mockRedis.set.mockResolvedValueOnce(null);
    await expect(persistOtp('user@test.com', '123456', 'coatcard')).rejects.toThrow('not acknowledged');
    expect(mockRedis.expire).not.toHaveBeenCalled();
  });

  it('rejects a missing storage acknowledgment before touching the attempts window', async () => {
    mockRedis.set.mockResolvedValueOnce(null);
    await expect(persistOtp('user@test.com', '123456', 'coatcard')).rejects.toThrow('not acknowledged');
    expect(mockRedis.expire).not.toHaveBeenCalled();
  });

  it('should EXPIRE the attempts key with the same TTL (does not DEL it)', async () => {
    await persistOtp('user@test.com', '123456');
    expect(mockRedis.expire).toHaveBeenCalledWith('otp_attempts:user@test.com', 600);
    expect(mockRedis.del).not.toHaveBeenCalled();
  });
});

describe('generateOtp()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return a 6-digit string', async () => {
    const otp = await generateOtp('user@test.com');
    expect(otp).toMatch(/^\d{6}$/);
  });

  it('should persist the OTP via SET (no pipeline)', async () => {
    await generateOtp('user@test.com');
    expect(mockRedis.set).toHaveBeenCalledWith('otp:user@test.com', '123456', 'EX', 600);
  });

  it('should EXPIRE the attempts key (not DEL) so attempts decay with the OTP', async () => {
    await generateOtp('user@test.com');
    expect(mockRedis.expire).toHaveBeenCalledWith('otp_attempts:user@test.com', 600);
    expect(mockRedis.del).not.toHaveBeenCalled();
  });
});

describe('verifyOtp()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return valid=true on correct OTP (result=2)', async () => {
    mockRedis.eval.mockResolvedValue(2);
    const result = await verifyOtp('user@test.com', '123456');
    expect(result.valid).toBe(true);
  });

  it('should return too_many_attempts on result=-1', async () => {
    mockRedis.eval.mockResolvedValue(-1);
    const result = await verifyOtp('user@test.com', '123456');
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('too_many_attempts');
  });

  it('should return otp_expired_or_not_found on result=0', async () => {
    mockRedis.eval.mockResolvedValue(0);
    const result = await verifyOtp('user@test.com', '123456');
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('otp_expired_or_not_found');
  });

  it('should return invalid_otp on result=1', async () => {
    mockRedis.eval.mockResolvedValue(1);
    const result = await verifyOtp('user@test.com', '999999');
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('invalid_otp');
  });
});

describe('atomic issuance record',()=>{
  it('persists one TTL-bound code and account record, including explicit absent identity',async()=>{
    await persistOtp('user@test.com','123456','flow',{issuanceAccountId:'account_a'});
    expect(mockRedis.set).toHaveBeenLastCalledWith('otp:flow:user@test.com','123456:account_a','EX',600);
    await persistOtp('user@test.com','654321','flow',{issuanceAccountId:null});
    expect(mockRedis.set).toHaveBeenLastCalledWith('otp:flow:user@test.com','654321:~','EX',600);
    await expect(persistOtp('user@test.com','123456','flow',{issuanceAccountId:'invalid:account'})).rejects.toThrow('Invalid OTP issuance identity');
  });
  it('returns only the identity atomically consumed alongside the verified code',async()=>{
    mockRedis.eval.mockResolvedValueOnce([2,'account_a']).mockResolvedValueOnce([2,'~']).mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    await expect(verifyOtp('user@test.com','123456')).resolves.toEqual({valid:true,issuanceAccountId:'account_a'});
    await expect(verifyOtp('user@test.com','123456')).resolves.toEqual({valid:true,issuanceAccountId:null});
    await expect(verifyOtp('user@test.com','123456')).resolves.toEqual({valid:true});
    await expect(verifyOtp('user@test.com','123456')).resolves.toEqual({valid:false,reason:'otp_expired_or_not_found'});
    const [script,keyCount,codeKey,attemptsKey]=mockRedis.eval.mock.calls.at(-1);
    expect(script).toContain("redis.call('DEL', KEYS[1])");
    expect(script).toContain('return {2, account}');
    expect([keyCount,codeKey,attemptsKey]).toEqual([2,'otp:user@test.com','otp_attempts:user@test.com']);
  });
  it('fails closed when identity in the verification result is corrupt',async()=>{
    mockRedis.eval.mockResolvedValueOnce([2,'account~bad']);
    await expect(verifyOtp('user@test.com','123456')).rejects.toThrow('not acknowledged');
  });
});
