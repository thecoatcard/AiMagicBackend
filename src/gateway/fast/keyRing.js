// The fast path shares in-memory provider leases across products. Developer API
// requests use the cache-only accessors, backed by the background API refresh.
import { getActiveCredentialMaterial, listSelectableGatewayCredentialIds } from '../../db/credentials.js';

const RING_TTL_MS = 30_000;
const MATERIAL_TTL_MS = 5 * 60_000;
const API_REFRESH_MS = 10_000;
const MATERIAL_REFRESH_BATCH = 8;
const API = 'api';

export function createKeyRing({
  listIds = listSelectableGatewayCredentialIds,
  loadMaterial = getActiveCredentialMaterial,
  now = Date.now,
} = {}) {
  const rings = new Map(); // product -> { ids, expires, loading }
  const leases = new Map(); // credentialId -> { token, until }
  const lastUsed = new Map(); // credentialId -> ms
  const materials = new Map(); // credentialId -> { key, expires }
  const apiBlocks = new Map(); // credentialId -> block; expires is Infinity while persisting
  let hydratingApi = null;
  let counter = 0;

  function refresh(product) {
    const entry = rings.get(product) ?? { ids: null, expires: 0, loading: null };
    entry.loading ??= listIds(product)
      .then(ids => { entry.ids = ids; entry.expires = now() + RING_TTL_MS; })
      .finally(() => { entry.loading = null; });
    rings.set(product, entry);
    return entry.loading;
  }

  /** Key ids for a product. Stale ids are served while a refresh runs in the background. */
  async function ids(product) {
    const entry = rings.get(product);
    if (!entry?.ids) { await refresh(product); return rings.get(product).ids; }
    if (entry.expires <= now()) refresh(product).catch(() => {});
    return entry.ids;
  }

  const isLeased = id => (leases.get(id)?.until ?? 0) > now();

  function pick(candidates, excludeIds) {
    const skip = new Set(excludeIds.map(id => id.toLowerCase()));
    let best = null;
    for (const id of candidates) {
      if (skip.has(id) || isLeased(id)) continue;
      if (best === null || (lastUsed.get(id) ?? 0) < (lastUsed.get(best) ?? 0)) best = id;
    }
    return best;
  }

  /** Picks the least recently used key that is free and not excluded. Null when none is free. */
  async function select({ product, excludeIds = [] }) {
    return pick(await ids(product), excludeIds);
  }

  function freshMaterial(id) {
    const hit = materials.get(id);
    return hit && hit.expires > now() ? hit.key : null;
  }

  function apiIds() {
    const entry = rings.get(API);
    return entry?.ids && entry.expires > now() ? entry.ids : [];
  }

  function apiBlocked(id) {
    const block = apiBlocks.get(id);
    if (!block) return false;
    if (block.expires > now()) return true;
    apiBlocks.delete(id);
    return false;
  }

  function selectCached({ excludeIds = [] }) {
    return pick(apiIds().filter(id => !apiBlocked(id) && freshMaterial(id) !== null), excludeIds);
  }

  function cachedMaterial(id) {
    return !apiBlocked(id) && apiIds().includes(id) ? freshMaterial(id) : null;
  }

  /** Preserve a local health change while its Mongo write and a scope refresh can still race. */
  function blockApi(id, write) {
    const block = { expires: Infinity };
    apiBlocks.set(id, block);
    const expire = () => { block.expires = now() + RING_TTL_MS; };
    void write.then(expire, expire);
  }

  function lease(id, ttlMs) {
    if (isLeased(id)) return null;
    const token = `${now()}-${++counter}`;
    leases.set(id, { token, until: now() + ttlMs });
    lastUsed.set(id, now());
    return token;
  }

  function release(id, token) {
    if (leases.get(id)?.token === token) leases.delete(id);
  }

  async function readMaterial(id) {
    const key = await loadMaterial(id);
    if (typeof key !== 'string' || key.length === 0) { materials.delete(id); return null; }
    materials.set(id, { key, expires: now() + MATERIAL_TTL_MS });
    return key;
  }

  /** A cold legacy fast-path miss may read MongoDB. */
  async function material(id) {
    return freshMaterial(id) ?? readMaterial(id);
  }

  function refreshApi() {
    if (hydratingApi) return hydratingApi;
    async function hydrate() {
      for (const id of apiBlocks.keys()) apiBlocked(id);
      await refresh(API);
      const soon = now() + 2 * API_REFRESH_MS;
      const candidates = apiIds().filter(id => !apiBlocked(id) && (materials.get(id)?.expires ?? 0) <= soon);
      for (let offset = 0; offset < candidates.length; offset += MATERIAL_REFRESH_BATCH) {
        await Promise.allSettled(candidates.slice(offset, offset + MATERIAL_REFRESH_BATCH).map(readMaterial));
      }
    }
    hydratingApi = hydrate().finally(() => { hydratingApi = null; });
    return hydratingApi;
  }

  /** Takes a key out at once, for example after the provider said it is leaked or invalid. */
  function drop(id) {
    materials.delete(id);
    for (const entry of rings.values()) if (entry.ids) entry.ids = entry.ids.filter(other => other !== id);
  }

  return { select, selectCached, lease, release, material, cachedMaterial, blockApi, refreshApi, drop, ids };
}

export const keyRing = createKeyRing();

export function startApiKeyRingRefresh({ refresh = keyRing.refreshApi } = {}) {
  const tick = () => { void refresh().catch(() => {}); };
  tick();
  const timer = setInterval(tick, API_REFRESH_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
