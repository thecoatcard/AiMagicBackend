import { describe, expect, it, vi } from 'vitest';
import { GATEWAY_PRODUCTS, seedGatewayCredentials } from '../../src/credentials/seedGatewayCredentials.js';

describe('seedGatewayCredentials', () => {
  it('stores each unique env key as a product-scoped credential when none is active', async () => {
    const create = vi.fn().mockResolvedValue({});
    const result = await seedGatewayCredentials({
      keys: ['key-a', 'key-b', 'key-a'], countActive: async () => 0, create,
    });
    expect(result).toEqual({ status: 'seeded', seeded: 2 });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledWith({ material: 'key-a', scope: { products: [...GATEWAY_PRODUCTS] } });
  });

  it('does nothing when an active credential already exists', async () => {
    const create = vi.fn();
    const result = await seedGatewayCredentials({ keys: ['key-a'], countActive: async () => 1, create });
    expect(result).toEqual({ status: 'already_present', seeded: 0 });
    expect(create).not.toHaveBeenCalled();
  });

  it('does nothing when there are no env keys', async () => {
    const countActive = vi.fn();
    const result = await seedGatewayCredentials({ keys: [], countActive, create: vi.fn() });
    expect(result).toEqual({ status: 'no_keys', seeded: 0 });
    expect(countActive).not.toHaveBeenCalled();
  });
});
