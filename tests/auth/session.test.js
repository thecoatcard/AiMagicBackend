import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockRedis } from '../helpers/mocks.js';

const mockRedis = createMockRedis();
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => mockRedis }));
vi.mock('../../src/config.js', () => ({
  config: {
    jwtSecret: 'test-secret-key',
    jwtExpiresIn: '7d',
    otpTtlMs: 600000,
  },
}));
vi.mock('../../src/redis/systemConfig.js', () => ({
  getMaxSessionsUser: vi.fn().mockResolvedValue(1),
  getMaxSessionsAdmin: vi.fn().mockResolvedValue(3),
}));

import jwt from 'jsonwebtoken';
import { config } from '../../src/config.js';
import { createSession, validateSession, invalidateSession } from '../../src/auth/session.js';

const SECRET = 'test-secret-key';

describe('createSession()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRedis.eval.mockResolvedValue(0);
  });

  it('should return a token and wasSuperseded flag', async () => {
    const result = await createSession('user@test.com', 'user', 'free');
    expect(result).toHaveProperty('token');
    expect(result).toHaveProperty('wasSuperseded');
    expect(typeof result.token).toBe('string');
  });

  it('should create a valid JWT with expected payload', async () => {
    const result = await createSession('user@test.com', 'user', 'free');
    const decoded = jwt.verify(result.token, SECRET);
    expect(decoded.email).toBe('user@test.com');
    expect(decoded.role).toBe('user');
    expect(decoded.plan).toBe('free');
    expect(decoded.sessionId).toBeDefined();
  });

  it('isolates the owner mobile app in its own session slot', async () => {
    const result = await createSession('owner@test.com', 'owner', 'premium', 'admin-mobile');
    const decoded = jwt.verify(result.token, SECRET);
    expect(decoded.client).toBe('admin-mobile');
    expect(mockRedis.eval.mock.calls.at(-1)?.[2]).toBe('sessions:v2:owner@test.com:admin-mobile');
  });

  it.each([['3600', 3600], ['30m', 1800]])('uses identical token and Redis lifetimes for %s', async (input, seconds) => {
    const original = config.jwtExpiresIn;
    config.jwtExpiresIn = input;
    try {
      const { token } = await createSession('fixture@example.invalid');
      const decoded = jwt.verify(token, SECRET);
      expect(decoded.exp - decoded.iat).toBe(seconds);
      expect(mockRedis.eval.mock.calls.at(-1)[5]).toBe(seconds);
    } finally { config.jwtExpiresIn = original; }
  });

  it('rejects an unrecognized duration before writing session state', async () => {
    const original = config.jwtExpiresIn;
    config.jwtExpiresIn = 'not-a-duration';
    try {
      await expect(createSession('fixture@example.invalid')).rejects.toThrow('JWT_EXPIRES_IN');
      expect(mockRedis.incr).not.toHaveBeenCalled();
      expect(mockRedis.eval).not.toHaveBeenCalled();
    } finally { config.jwtExpiresIn = original; }
  });

  it('should call Redis eval for atomic session creation', async () => {
    await createSession('user@test.com', 'user', 'free');
    expect(mockRedis.eval).toHaveBeenCalled();
  });

  it('should report wasSuperseded=true when old sessions removed', async () => {
    mockRedis.eval.mockResolvedValue(1);
    const result = await createSession('user@test.com', 'user', 'free');
    expect(result.wasSuperseded).toBe(true);
  });

  it('should report wasSuperseded=false when no sessions removed', async () => {
    mockRedis.eval.mockResolvedValue(0);
    const result = await createSession('user@test.com', 'user', 'free');
    expect(result.wasSuperseded).toBe(false);
  });
});

describe('validateSession()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return valid=true for a valid token with active session', async () => {
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1', role: 'user', plan: 'free' }, SECRET, { expiresIn: '1h' });
    mockRedis.zscore.mockResolvedValue('12345');
    const result = await validateSession(token);
    expect(result.valid).toBe(true);
    expect(result.email).toBe('user@test.com');
  });

  it('should return valid=false for expired token', async () => {
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1' }, SECRET, { expiresIn: '-1s' });
    const result = await validateSession(token);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('token_expired');
  });

  it('should return valid=false for invalid token', async () => {
    const result = await validateSession('garbage-token');
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('invalid_token');
  });

  it('should return valid=false when session not in Redis', async () => {
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1', role: 'user' }, SECRET, { expiresIn: '1h' });
    mockRedis.zscore.mockResolvedValue(null);
    const result = await validateSession(token);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('session_superseded');
  });
});

describe('invalidateSession()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should remove specific session with zrem', async () => {
    await invalidateSession('user@test.com', 'sess1');
    expect(mockRedis.zrem).toHaveBeenCalled();
  });

  it('should remove all sessions with del when no sessionId', async () => {
    await invalidateSession('user@test.com');
    expect(mockRedis.del).toHaveBeenCalled();
  });
});

describe('per client session slots', () => {
  beforeEach(() => { vi.clearAllMocks(); mockRedis.eval.mockResolvedValue(0); });

  it('stores each client in its own key so apps do not evict each other', async () => {
    await createSession('user@test.com', 'user', 'free', 'flow');
    await createSession('user@test.com', 'user', 'free', 'dictation');
    const keys = mockRedis.eval.mock.calls.map(call => call[2]);
    expect(keys).toEqual(['sessions:v2:user@test.com:flow', 'sessions:v2:user@test.com:dictation']);
  });

  it('keeps the shared key when no client is sent and ignores unknown clients', async () => {
    await createSession('user@test.com', 'user', 'free');
    await createSession('user@test.com', 'user', 'free', 'bogus');
    expect(mockRedis.eval.mock.calls.map(call => call[2])).toEqual(['sessions:v2:user@test.com', 'sessions:v2:user@test.com']);
  });

  it('validates against the slot named in the token', async () => {
    const { token } = await createSession('user@test.com', 'user', 'free', 'flow');
    mockRedis.zscore.mockResolvedValue('1');
    const result = await validateSession(token);
    expect(result).toMatchObject({ valid: true, client: 'flow' });
    expect(mockRedis.zscore.mock.calls.at(-1)[0]).toBe('sessions:v2:user@test.com:flow');
  });
});

it('uses different authenticated session keys for ordinary Coatcard, Flow and unnamed app sign-ins', async () => {
  mockRedis.eval.mockClear().mockResolvedValue(0);
  for (const client of ['coatcard', 'flow', null]) {
    const result = await createSession('member@example.test', 'user', 'free', client);
    expect(jwt.verify(result.token, SECRET).client).toBe(client ?? undefined);
  }
  expect(mockRedis.eval.mock.calls.map(call => call[2])).toEqual([
    'sessions:v2:member@example.test:coatcard', 'sessions:v2:member@example.test:flow', 'sessions:v2:member@example.test',
  ]);
});


describe('immutable bootstrap identity',()=>{
  it('signs the verified database identity in new legacy-slot OTP session tokens and validates it without changing old token shape',async()=>{
    const accountId='65c0a10123456789abcdef01';
    mockRedis.zscore.mockResolvedValue('1');
    const {token}=await createSession('user@test.com','user','free','flow',{accountId});
    expect(jwt.verify(token,SECRET).account_id).toBe(accountId);
    expect(await validateSession(token)).toMatchObject({valid:true,accountId});
    const old=await createSession('user@test.com','user','free','flow');
    expect((await validateSession(old.token)).accountId).toBeUndefined();
  });
});
