import { describe, expect, it, vi } from 'vitest';

const find = vi.hoisted(() => vi.fn());
vi.mock('../../src/db/client.js', () => ({
  getDb: async () => ({ collection: () => ({ find }) }),
}));

import { selectGatewayCredentialId } from '../../src/db/credentials.js';

const id = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';

describe('selectGatewayCredentialId()', () => {
  it('queries active, non-quarantined, product-scoped credentials without a live lease', async () => {
    find.mockReturnValue({ limit: () => ({ toArray: async () => [{ credential_id: id }] }) });
    expect(await selectGatewayCredentialId({ product: 'flow' })).toBe(id);
    const [filter, options] = find.mock.calls[0];
    expect(filter).toMatchObject({
      owner: 'platform', kind: 'provider_api_key', state: 'active',
      quarantined: { $ne: true }, 'scope.products': { $type: 'array', $eq: 'flow' },
    });
    expect(filter.$expr).toBeDefined();
    // A key cooling after a provider 429 is skipped.
    expect(filter.gateway_cooldown_until).toEqual({ $not: { $gt: expect.any(Date) } });
    expect(options.projection).toEqual({ _id: 0, credential_id: 1 });
  });

  it('returns null when none is free and rejects a bad product', async () => {
    find.mockReturnValue({ limit: () => ({ toArray: async () => [] }) });
    expect(await selectGatewayCredentialId({ product: 'web' })).toBeNull();
    await expect(selectGatewayCredentialId({ product: 'Bad Product' })).rejects.toThrow(TypeError);
  });

  it('allows Coatcard only by explicit scope or the complete original default pool', async () => {
    find.mockReturnValue({ limit: () => ({ toArray: async () => [] }) });
    await selectGatewayCredentialId({ product: 'coatcard' });
    const filter = find.mock.lastCall[0];
    expect(filter).toMatchObject({
      owner: 'platform', kind: 'provider_api_key', state: 'active',
      quarantined: { $ne: true }, gateway_cooldown_until: { $not: { $gt: expect.any(Date) } },
    });
    expect(filter.$or).toEqual([
      { 'scope.products': { $type: 'array', $eq: 'coatcard' } },
      { 'scope.products': { $all: ['web', 'flow', 'dictation', 'interview', 'api'], $size: 5 } },
    ]);
  });

  it('excludes credentials already tried for this model', async () => {
    find.mockReturnValue({ limit: () => ({ toArray: async () => [] }) });
    await selectGatewayCredentialId({ product: 'web', excludeIds: [id] });
    expect(find.mock.lastCall[0].credential_id).toEqual({ $nin: [id] });
  });
});
