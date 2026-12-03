import { beforeEach, describe, expect, it } from 'vitest';
import {
  DAILY_COOLDOWN_MS, MINUTE_COOLDOWN_MS, MODEL_DEMOTE_MS, coolingKeyIds, coolingModelCount, isKeyCooling,
  isModelDemoted, markModelFailed, markRateLimited, orderModels, resetProviderHealth,
} from '../../src/gateway/providerHealth.js';
import { rateLimitScope } from '../../src/gateway/providerErrors.js';

const now = 1_000_000;

describe('providerHealth', () => {
  beforeEach(() => resetProviderHealth());

  it('cools only the key and model pair, and lets it recover', () => {
    markRateLimited('k1', 'm1', { now });
    expect(isKeyCooling('k1', 'm1', now + 1)).toBe(true);
    expect(isKeyCooling('k1', 'm2', now + 1)).toBe(false);
    expect(isKeyCooling('k2', 'm1', now + 1)).toBe(false);
    expect(isKeyCooling('k1', 'm1', now + MINUTE_COOLDOWN_MS)).toBe(false);
  });

  it('uses a longer cooldown for a per day quota', () => {
    markRateLimited('k1', 'm1', { scope: 'day', now });
    expect(isKeyCooling('k1', 'm1', now + MINUTE_COOLDOWN_MS + 1)).toBe(true);
    expect(isKeyCooling('k1', 'm1', now + DAILY_COOLDOWN_MS)).toBe(false);
  });

  it('demotes a model only after two keys are limited, and only for a short time', () => {
    markRateLimited('k1', 'm1', { now });
    expect(orderModels(['m1', 'm2'], now + 1)).toEqual(['m1', 'm2']);
    markRateLimited('k2', 'm1', { now });
    expect(orderModels(['m1', 'm2'], now + 1)).toEqual(['m2', 'm1']);
    expect(orderModels(['m1', 'm2'], now + MODEL_DEMOTE_MS)).toEqual(['m1', 'm2']);
  });

  it('never drops a model, even when all are demoted', () => {
    markModelFailed('m1', now);
    markModelFailed('m2', now);
    expect(orderModels(['m1', 'm2'], now + 1)).toEqual(['m1', 'm2']);
    expect(isModelDemoted('m1', now + 1)).toBe(true);
  });

  it('lists cooling keys per model and counts models per key', () => {
    markRateLimited('k1', 'm1', { now });
    markRateLimited('k1', 'm2', { now });
    markRateLimited('k2', 'm1', { now });
    expect(coolingKeyIds('m1', now + 1).sort()).toEqual(['k1', 'k2']);
    expect(coolingModelCount('k1', now + 1)).toBe(2);
    expect(coolingModelCount('k2', now + 1)).toBe(1);
  });
});

describe('rateLimitScope', () => {
  it('detects a daily quota and treats anything else as per minute', () => {
    const day = { error: { details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } };
    expect(rateLimitScope(day)).toBe('day');
    expect(rateLimitScope({ error: { message: 'Resource exhausted' } })).toBe('minute');
    expect(rateLimitScope(null)).toBe('minute');
  });
});
