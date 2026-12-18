import { describe, expect, it, vi } from 'vitest';
import { boundKeyHealth, createKeyRing } from '../../../src/gateway/fast/keyRing.js';

const ids = ['a', 'b', 'c'];

function make(overrides = {}) {
  let clock = 1_000;
  const listIds = vi.fn().mockResolvedValue(ids);
  const loadMaterial = vi.fn().mockResolvedValue('secret');
  const ring = createKeyRing({ listIds, loadMaterial, now: () => clock, ...overrides });
  return { ring, listIds, loadMaterial, tick: ms => { clock += ms; } };
}

describe('key ring', () => {
  it('bounds the request wait without treating a missing acknowledgement as success', async () => {
    vi.useFakeTimers();
    try {
      const pending = Promise.withResolvers();
      const observed = expect(boundKeyHealth(pending.promise, 5000)).rejects.toThrow('Credential health outcome unconfirmed');
      await vi.advanceTimersByTimeAsync(5000);
      await observed;
      pending.resolve(true);
      await expect(pending.promise).resolves.toBe(true);
    } finally { vi.useRealTimers(); }
  });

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
    expect(await ring.material('a')).toBeNull();
    expect(loadMaterial).toHaveBeenCalledOnce();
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

  it('keeps a stalled write unavailable and reconciles only after fresh durable evidence', async () => {
    const { ring, tick, listIds } = make();
    await ring.refreshApi();
    const write = Promise.withResolvers();
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    ring.blockApi('a', write.promise, { confirm });
    expect(ring.healthPersistence()).toEqual({ pending: 1, unconfirmed: 0, settling: 0 });
    tick(5500);
    await ring.refreshApi();
    expect(confirm).toHaveBeenCalledOnce();
    expect(ring.healthPersistence().unconfirmed).toBe(1);
    expect(ring.lease('a', 1000)).toBeNull();
    tick(10_000);
    listIds.mockResolvedValueOnce(['b', 'c']);
    await ring.refreshApi();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(ring.healthPersistence()).toEqual({ pending: 0, unconfirmed: 0, settling: 1 });
    expect(ring.cachedMaterial('a')).toBeNull();
    tick(31_000);
    listIds.mockResolvedValueOnce(['b', 'c']);
    await ring.refreshApi();
    expect(ring.healthPersistence()).toEqual({ pending: 0, unconfirmed: 0, settling: 0 });
    expect(ring.cachedMaterial('a')).toBeNull();
  });

  it('blocks quarantined credentials from both fast rings even if a fill was in flight', async () => {
    const { ring, loadMaterial } = make();
    const reading = Promise.withResolvers();
    const write = Promise.withResolvers();
    loadMaterial.mockReturnValueOnce(reading.promise);
    const old = ring.material('a');
    ring.drop('a');
    ring.blockApi('a', write.promise);
    await ring.refreshApi();
    reading.resolve('stale-material');
    expect(await old).toBeNull();
    expect(ring.cachedMaterial('a')).toBeNull();
    expect(await ring.select({ product: 'flow', excludeIds: ['b', 'c'] })).toBeNull();
    expect(ring.lease('a', 1000)).toBeNull();
    write.resolve();
  });

  it('reloads a removed and re-added key without breaking its active lease', async () => {
    const { ring, listIds, loadMaterial } = make();
    listIds.mockResolvedValueOnce(['a']).mockResolvedValueOnce([]).mockResolvedValueOnce(['a']);
    loadMaterial.mockResolvedValueOnce('synthetic-first').mockResolvedValueOnce('synthetic-second');

    await ring.refreshApi();
    const token = ring.lease('a', 10_000);
    await ring.refreshApi();
    expect(ring.cachedMaterial('a')).toBeNull();
    await ring.refreshApi();
    expect(ring.cachedMaterial('a')).toBe('synthetic-second');
    expect(loadMaterial).toHaveBeenCalledTimes(2);
    expect(ring.lease('a', 1000)).toBeNull();
    ring.release('a', token);
    expect(ring.lease('a', 1000)).not.toBeNull();
  });

  it('keeps shared material whenever a different scope still lists the credential', async () => {
    const { ring, listIds, loadMaterial } = make();
    listIds.mockImplementation(async product => product === 'flow' ? ['a'] : []);
    expect(await ring.select({ product: 'flow' })).toBe('a');
    listIds.mockResolvedValueOnce(['a']);
    await ring.refreshApi();
    await ring.refreshApi();
    expect(ring.cachedMaterial('a')).toBeNull();
    expect(await ring.material('a')).toBe('secret');
    expect(loadMaterial).toHaveBeenCalledOnce();
  });

  it('discards a slow material lookup that finishes after its last scope removed the key', async () => {
    const { ring, listIds, loadMaterial } = make();
    listIds.mockResolvedValueOnce(['a']).mockResolvedValueOnce([]);
    loadMaterial.mockResolvedValueOnce(null);
    await ring.refreshApi();
    const pending = Promise.withResolvers();
    loadMaterial.mockReturnValueOnce(pending.promise);
    const read = ring.material('a');
    await ring.refreshApi();
    pending.resolve('synthetic-late');
    expect(await read).toBeNull();
  });

  it('does not cache a key that cannot be read', async () => {
    const loadMaterial = vi.fn().mockResolvedValue(null);
    const { ring } = make({ loadMaterial });
    expect(await ring.material('a')).toBeNull();
    expect(await ring.material('a')).toBeNull();
    expect(loadMaterial).toHaveBeenCalledTimes(2);
  });
});
