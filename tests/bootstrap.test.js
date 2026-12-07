import { describe, expect, it, vi } from 'vitest';
import { initializePersistence } from '../src/bootstrap.js';

describe('initializePersistence', () => {
  it('rejects when a mandatory index operation fails', async () => {
    const indexFailure = new Error('index creation failed');
    const ensureOwner = vi.fn();

    await expect(initializePersistence({
      getDb: vi.fn().mockResolvedValue({}),
      ensureIndexes: [
        vi.fn().mockResolvedValue(undefined),
        vi.fn().mockRejectedValue(indexFailure),
      ],
      ensureOwner,
      ownerEmail: 'owner@example.com',
    })).rejects.toBe(indexFailure);

    expect(ensureOwner).not.toHaveBeenCalled();
  });
});

describe('warmGatewayQuota', () => {
  it('rebuilds quota state once at startup when recovery is on', async () => {
    const { warmGatewayQuota } = await import('../src/bootstrap.js');
    const ensureReady = vi.fn().mockResolvedValue(undefined);
    await warmGatewayQuota({ isEnabled: () => true, ensureReady, log: { warn: vi.fn() } });
    expect(ensureReady).toHaveBeenCalledTimes(1);
  });

  it('does nothing when recovery is off', async () => {
    const { warmGatewayQuota } = await import('../src/bootstrap.js');
    const ensureReady = vi.fn();
    await warmGatewayQuota({ isEnabled: () => false, ensureReady, log: { warn: vi.fn() } });
    expect(ensureReady).not.toHaveBeenCalled();
  });

  it('logs and resolves when Redis or MongoDB fails, so startup is never blocked', async () => {
    const { warmGatewayQuota } = await import('../src/bootstrap.js');
    const failure = new Error('journal down');
    const log = { warn: vi.fn() };
    await expect(warmGatewayQuota({ isEnabled: () => true, ensureReady: vi.fn().mockRejectedValue(failure), log }))
      .resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith({ err: failure }, expect.any(String));
  });
});
