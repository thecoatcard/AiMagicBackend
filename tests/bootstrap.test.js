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
