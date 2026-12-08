import { describe, expect, it, vi } from 'vitest';
import { createKeyRing } from '../../../src/gateway/fast/keyRing.js';

const ids = ['a', 'b', 'c'];

function make(overrides = {}) {
  let clock = 1_000;
  const listIds = vi.fn().mockResolvedValue(ids);
  const loadMaterial = vi.fn().mockResolvedValue('secret');
  const ring = createKeyRing({ listIds, loadMaterial, now: () => clock, ...overrides });
  return { ring, listIds, loadMaterial, tick: ms => { clock += ms; } };
}

describe('key ring', () => {
  it('picks the least recently used free key and skips leased and excluded ones', async () => {
    const { ring } = make();
    expect(await ring.select({ product: 'p' })).toBe('a');
    ring.lease('a', 1000);
    expect(await ring.select({ product: 'p' })).toBe('b');
    ring.lease('b', 1000);
    expect(await ring.select({ product: 'p', excludeIds: ['c'] })).toBeNull();
    expect(await ring.select({ product: 'p' })).toBe('c');
  });

  it('keeps a lease exclusive until it is released or expires', async () => {
    const { ring, tick } = make();
    const token = ring.lease('a', 1000);
    expect(ring.lease('a', 1000)).toBeNull();
    ring.release('a', 'wrong-token');
    expect(ring.lease('a', 1000)).toBeNull();
    ring.release('a', token);
    expect(ring.lease('a', 1000)).not.toBeNull();
    tick(1500);
    expect(ring.lease('a', 1000)).not.toBeNull();
  });

  it('reads the database once for the key ids and once for a key, then serves from memory', async () => {
    const { ring, listIds, loadMaterial } = make();
    await ring.select({ product: 'p' });
    await ring.select({ product: 'p' });
    expect(listIds).toHaveBeenCalledOnce();
    expect(await ring.material('a')).toBe('secret');
    expect(await ring.material('a')).toBe('secret');
    expect(loadMaterial).toHaveBeenCalledOnce();
  });

  it('serves stale ids while it refreshes in the background', async () => {
    const { ring, listIds, tick } = make();
    await ring.select({ product: 'p' });
    tick(31_000);
    listIds.mockResolvedValue(['z']);
    expect(await ring.select({ product: 'p' })).toBe('a');
    await Promise.resolve();
    await Promise.resolve();
    expect(listIds).toHaveBeenCalledTimes(2);
  });

  it('drops a key at once and forgets its material', async () => {
    const { ring, loadMaterial } = make();
    await ring.material('a');
    await ring.select({ product: 'p' });
    ring.drop('a');
    expect(await ring.select({ product: 'p' })).toBe('b');
    await ring.material('a');
    expect(loadMaterial).toHaveBeenCalledTimes(2);
  });

  it('combines API-scoped cache freshness, local health and shared leases', async () => {
    const { ring, listIds, loadMaterial, tick } = make();
    expect(ring.selectCached({})).toBeNull();
    expect(ring.cachedMaterial('a')).toBeNull();
    expect(listIds).not.toHaveBeenCalled();
    expect(loadMaterial).not.toHaveBeenCalled();

    await ring.refreshApi();
    expect(listIds).toHaveBeenCalledExactlyOnceWith('api');
    expect(ring.selectCached({})).toBe('a');
    expect(ring.cachedMaterial('a')).toBe('secret');
    const token = ring.lease('a', 1000);
    expect(ring.selectCached({})).toBe('b');
    ring.release('a', token);

    const pendingWrite = Promise.withResolvers();
    ring.drop('a');
    ring.blockApi('a', pendingWrite.promise);
    await ring.refreshApi();
    expect(ring.cachedMaterial('a')).toBeNull();
    expect(ring.selectCached({ excludeIds: ['b', 'c'] })).toBeNull();

    pendingWrite.reject(new Error('test datastore failure'));
    await Promise.resolve();
    tick(31_000);
    expect(ring.selectCached({})).toBeNull();
    listIds.mockResolvedValueOnce(['b', 'c']);
    await ring.refreshApi();
    expect(ring.cachedMaterial('a')).toBeNull();
    expect(ring.selectCached({})).toBe('b');
  });

  it('does not cache a key that cannot be read', async () => {
    const loadMaterial = vi.fn().mockResolvedValue(null);
    const { ring } = make({ loadMaterial });
    expect(await ring.material('a')).toBeNull();
    expect(await ring.material('a')).toBeNull();
    expect(loadMaterial).toHaveBeenCalledTimes(2);
  });
});
