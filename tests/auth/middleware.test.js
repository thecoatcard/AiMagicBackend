import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockReply, createMockRequest, createMockRedis } from '../helpers/mocks.js';

// Mock dependencies before importing module under test
const mockRedis = createMockRedis();
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => mockRedis }));
vi.mock('../../src/config.js', () => ({
  config: {
    jwtSecret: 'test-secret-key',
    jwtExpiresIn: '7d',
    ownerEmail: 'owner@test.com',
  },
}));
vi.mock('../../src/db/users.js', () => ({
  getUser: vi.fn(),
}));
vi.mock('../../src/redis/systemConfig.js', () => ({
  getMaxSessionsUser: vi.fn().mockResolvedValue(1),
  getMaxSessionsAdmin: vi.fn().mockResolvedValue(3),
}));

import jwt from 'jsonwebtoken';
import { authenticate } from '../../src/auth/middleware.js';
import { getUser } from '../../src/db/users.js';

const SECRET = 'test-secret-key';

describe('authenticate()', () => {
  let request, reply;

  beforeEach(() => {
    vi.clearAllMocks();
    request = createMockRequest();
    reply = createMockReply();
    getUser.mockResolvedValue({ email: 'user@test.com', role: 'user', status: 'active' });
    mockRedis.zscore.mockResolvedValue('12345');
  });

  it('should return 401 when no Authorization header', async () => {
    await authenticate(request, reply);
    expect(reply.status).toHaveBeenCalledWith(401);
    expect(reply._body.code).toBe('UNAUTHORIZED');
  });

  it('should return 401 for invalid token', async () => {
    request.headers['authorization'] = 'Bearer invalid-token';
    await authenticate(request, reply);
    expect(reply.status).toHaveBeenCalledWith(401);
    expect(reply._body.error).toBe('invalid_token');
  });

  it('should return 401 for expired token', async () => {
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1' }, SECRET, { expiresIn: '-1s' });
    request.headers['authorization'] = `Bearer ${token}`;
    await authenticate(request, reply);
    expect(reply.status).toHaveBeenCalledWith(401);
    expect(reply._body.error).toBe('token_expired');
  });

  it('should set request.user on valid token with active session', async () => {
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1', role: 'user' }, SECRET, { expiresIn: '1h' });
    request.headers['authorization'] = `Bearer ${token}`;
    await authenticate(request, reply);
    expect(request.user).toBeDefined();
    expect(request.user.email).toBe('user@test.com');
    expect(request.user.role).toBe('user');
  });

  it('should return 401 when session is invalidated in Redis', async () => {
    mockRedis.zscore.mockResolvedValue(null);
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1', role: 'user' }, SECRET, { expiresIn: '1h' });
    request.headers['authorization'] = `Bearer ${token}`;
    await authenticate(request, reply);
    expect(reply.status).toHaveBeenCalledWith(401);
  });

  it('checks both stores concurrently and waits for the session before granting access', async () => {
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1' }, SECRET);
    request.headers.authorization = 'Bearer ' + token;
    let resolveSession;
    mockRedis.zscore.mockReturnValueOnce(new Promise(resolve => { resolveSession = resolve; }));
    const pending = authenticate(request, reply);
    expect(getUser).toHaveBeenCalledWith('user@test.com');
    resolveSession(null);
    await pending;
    expect(reply.status).toHaveBeenCalledWith(401);
    expect(request.user?.sessionId).toBeUndefined();
  });

  it('reports a temporary session store failure without invalidating the login', async () => {
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1' }, SECRET);
    request.headers.authorization = 'Bearer ' + token;
    mockRedis.zscore.mockRejectedValueOnce(new Error('session storage busy'));
    await authenticate(request, reply);
    expect(reply.status).toHaveBeenCalledWith(503);
    expect(reply._body.code).toBe('UNAVAILABLE');
  });

  it('should return 403 when user is blocked', async () => {
    getUser.mockResolvedValue({ email: 'user@test.com', role: 'user', status: 'blocked' });
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1', role: 'user' }, SECRET, { expiresIn: '1h' });
    request.headers['authorization'] = `Bearer ${token}`;
    await authenticate(request, reply);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(reply._body.code).toBe('ACCOUNT_BLOCKED');
  });

  it('should reject a valid session when its account no longer exists', async () => {
    getUser.mockResolvedValue(null);
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1', role: 'user' }, SECRET, { expiresIn: '1h' });
    request.headers['authorization'] = `Bearer ${token}`;
    await authenticate(request, reply);
    expect(reply.status).toHaveBeenCalledWith(401);
    expect(reply._body).toEqual({ error: 'account_unavailable', code: 'UNAUTHORIZED' });
    expect(request.user).toBeNull();
  });

  it('should fail closed with a service error when account storage is unavailable', async () => {
    getUser.mockRejectedValue(new Error('database unavailable'));
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1', role: 'user' }, SECRET, { expiresIn: '1h' });
    request.headers['authorization'] = `Bearer ${token}`;
    await authenticate(request, reply);
    expect(reply.status).toHaveBeenCalledWith(503);
    expect(reply._body).toEqual({ error: 'Authentication service is unavailable', code: 'UNAVAILABLE' });
    expect(request.user).toBeNull();
  });

  it('should override role to owner for ownerEmail', async () => {
    getUser.mockResolvedValue({ email: 'owner@test.com', role: 'user', status: 'active' });
    const token = jwt.sign({ email: 'owner@test.com', sessionId: 'sess1', role: 'user' }, SECRET, { expiresIn: '1h' });
    request.headers['authorization'] = `Bearer ${token}`;
    await authenticate(request, reply);
    expect(request.user.role).toBe('owner');
  });

  it('should treat a historical user without a status field as active', async () => {
    getUser.mockResolvedValue({ email: 'user@test.com', role: 'user' });
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1', role: 'user' }, SECRET, { expiresIn: '1h' });
    request.headers['authorization'] = `Bearer ${token}`;
    await authenticate(request, reply);
    expect(request.user).toMatchObject({ email: 'user@test.com', role: 'user' });
    expect(reply.status).not.toHaveBeenCalled();
  });

  it('requires old unbound support tokens to be reissued before reading', async () => {
    const token = jwt.sign({ email: 'user@test.com', role: 'user', impersonated: true, impersonator: 'admin@test.com' }, SECRET, { expiresIn: '1h' });
    request.headers['authorization'] = `Bearer ${token}`;
    request.method = 'GET';
    await authenticate(request, reply);
    expect(reply.status).toHaveBeenCalledWith(401);
    expect(reply._body.code).toBe('UNAUTHORIZED');
  });

  it('should block mutating methods on impersonated tokens', async () => {
    const token = jwt.sign({ email: 'user@test.com', role: 'user', impersonated: true, impersonator: 'admin@test.com' }, SECRET, { expiresIn: '1h' });
    request.headers['authorization'] = `Bearer ${token}`;
    request.method = 'POST';
    await authenticate(request, reply);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(reply._body.code).toBe('IMPERSONATION_READ_ONLY');
  });

  it('should accept token from query parameter', async () => {
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1', role: 'user' }, SECRET, { expiresIn: '1h' });
    request.query = { token };
    await authenticate(request, reply);
    expect(request.user).toBeDefined();
    expect(request.user.email).toBe('user@test.com');
  });

  it('rejects query and support tokens at the bound recovery auth hook before generic lookup',async()=>{
    request.url='/v2/ai/recovery/status';
    const token=jwt.sign({email:'user@test.com',sessionId:'fixture'},SECRET);
    request.query={token};await authenticate(request,reply);
    expect(reply.status).toHaveBeenCalledWith(401);expect(reply._body.error).toBe('Query tokens are not accepted on AI routes');expect(getUser).not.toHaveBeenCalled();
    reply=createMockReply();request.query={};request.headers.authorization='Bearer '+jwt.sign({email:'user@test.com',sessionId:'fixture',impersonated:true},SECRET);
    await authenticate(request,reply);expect(reply.status).toHaveBeenCalledWith(403);expect(reply._body.error).toBe('Support sessions cannot use AI');expect(getUser).not.toHaveBeenCalled();
  });

  it('should reject query tokens on new AI routes', async () => {
    const token = jwt.sign({ email: 'user@test.com', sessionId: 'sess1', role: 'user' }, SECRET, { expiresIn: '1h' });
    request.url = '/v1/ai/generate';
    request.query = { token };
    await authenticate(request, reply);
    expect(reply.status).toHaveBeenCalledWith(401);
    expect(reply._body.code).toBe('UNAUTHORIZED');
  });
});
