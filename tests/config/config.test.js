import { describe, it, expect, vi } from 'vitest';

// Set env vars in vi.hoisted so they run before imports are resolved
vi.hoisted(() => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'test-jwt-secret';
  process.env.PORT = '4000';
  process.env.REDIS_URL = 'redis://primary:6379';
  process.env.REDIS_URLS = 'redis://localhost:6379';
  process.env.GEMINI_KEYS = 'key1,key2';
  process.env.DEFAULT_MODEL = 'test-model';
  process.env.OWNER_EMAIL = 'owner@test.com';
  process.env.FRONTEND_URL = 'http://web.example.test:3000/app';
  process.env.CORS_ORIGINS = 'https://admin.example.test/settings, http://web.example.test:3000/';
});

// Mock dotenv/config to prevent .env file from overriding test env vars
vi.mock('dotenv/config', () => ({}));

import { config } from '../../src/config.js';

describe('config', () => {
  it('should parse PORT from env', () => {
    expect(config.port).toBe(4000);
  });

  it('uses REDIS_URL as primary and keeps REDIS_URLS as failover', () => {
    expect(config.redisUrls).toEqual(['redis://primary:6379', 'redis://localhost:6379']);
  });

  it('should parse geminiKeys from GEMINI_KEYS', () => {
    expect(config.geminiKeys).toContain('key1');
    expect(config.geminiKeys).toContain('key2');
  });

  it('should set defaultModel from env', () => {
    expect(config.defaultModel).toBe('test-model');
  });

  it('should set ownerEmail from env', () => {
    expect(config.ownerEmail).toBe('owner@test.com');
  });

  it('should normalize and deduplicate web and additional CORS origins', () => {
    expect(config.corsOrigins).toEqual([
      'http://web.example.test:3000',
      'https://admin.example.test',
    ]);
  });

  it('should set jwtSecret from env', () => {
    expect(config.jwtSecret).toBe('test-jwt-secret');
  });

  it('should have default cooldownMs', () => {
    expect(config.cooldownMs).toBeGreaterThan(0);
  });

  it('should have default maxRetries', () => {
    expect(config.maxRetries).toBeGreaterThan(0);
  });
});

describe('shared gateway pool configuration', () => {
  it.each([undefined, '', 'off', 'shadow', 'enforce'])('accepts the supported mode %s', async mode => {
    vi.resetModules();
    vi.stubEnv('GATEWAY_SHARED_POOL_MODE', mode);
    try {
      const { config: fresh } = await import('../../src/config.js');
      expect(fresh.gatewaySharedPoolMode).toBe(mode || 'off');
    } finally { vi.unstubAllEnvs(); }
  });

  it('reports a malformed setting rather than silently disabling shared quota', async () => {
    vi.resetModules();
    vi.stubEnv('GATEWAY_SHARED_POOL_MODE', 'enfroce');
    try {
      await expect(import('../../src/config.js')).rejects.toThrow('GATEWAY_SHARED_POOL_MODE');
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('config legacyCredentialMode', () => {
  it('defaults to the plaintext legacy pool', () => {
    expect(config.legacyCredentialMode).toBe('plaintext');
  });

  it('rejects an unknown mode at startup', async () => {
    vi.resetModules();
    vi.stubEnv('LEGACY_CREDENTIAL_MODE', 'hybrid');
    await expect(import('../../src/config.js')).rejects.toThrow('LEGACY_CREDENTIAL_MODE');
    vi.unstubAllEnvs();
  });
});
