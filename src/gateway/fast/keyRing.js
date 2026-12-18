// The fast path shares in-memory provider leases across products. Developer API
// requests use the cache-only accessors, backed by the background API refresh.
import { getActiveCredentialMaterial, listSelectableGatewayCredentialIds } from '../../db/credentials.js';

const RING_TTL_MS = 30_000;
const MATERIAL_TTL_MS = 5 * 60_000;
const API_REFRESH_MS = 10_000;
const MATERIAL_REFRESH_BATCH = 8;
const API = 'api';
export const KEY_HEALTH_WRITE_MS = 5000;
const RECOVERY_READ_BUDGET_MS = 2000;

export async function boundKeyHealth(promise, ms = KEY_HEALTH_WRITE_MS) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Credential health outcome unconfirmed')), ms);
      timer.unref?.();
    })]);
  } finally { clearTimeout(timer); }
}

export function createKeyRing({
  listIds = listSelectableGatewayCredentialIds,
  loadMaterial = getActiveCredentialMaterial,
  now = Date.now,
} = {}) {
  const rings = new Map(); // product -> { ids, expires, loading }
  const leases = new Map(); // credentialId -> { token, until }
  const lastUsed = new Map(); // credentialId -> ms
  const materials = new Map(); // credentialId -> { key, expires }
  const apiBlocks = new Map(); // credentialId -> pending, unconfirmed, or settling
  let hydratingApi = null;
  let counter = 0;
  let invalidation = 0;

  function purgeExpired() {
    const time = now();
    for (const [id, hit] of materials) if (hit.expires <= time) materials.delete(id);
    for (const [id, lease] of leases) if (lease.until <= time) leases.delete(id);
    for (const [id, used] of lastUsed) {
      if (!leases.has(id) && used + MATERIAL_TTL_MS <= time) lastUsed.delete(id);
    }
  }

  function refresh(product) {
    const entry = rings.get(product) ?? { ids: null, expires: 0, loading: null };
    entry.loading ??= listIds(product)
      .then(ids => {
        const previous = entry.ids;
        entry.ids = ids;
        entry.expires = now() + RING_TTL_MS;
        if (!previous) return;
        const eligible = new Set();
        for (const scope of rings.values()) for (const id of scope.ids ?? []) eligible.add(id);
        for (const id of previous) {
          if (eligible.has(id)) continue;
          // Invalidate any material read started before a scope removed the key.
          invalidation++;
          materials.delete(id);
          lastUsed.delete(id);
          // An active lease is left alone until it settles or expires.
        }
      })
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
      if (skip.has(id) || isLeased(id) || apiBlocked(id)) continue;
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
    if (!hit) return null;
    if (hit.expires > now()) return hit.key;
    materials.delete(id);
    return null;
  }

  function apiIds() {
    const entry = rings.get(API);
    return entry?.ids && entry.expires > now() ? entry.ids : [];
  }

  function apiBlocked(id) {
    const block = apiBlocks.get(id);
    if (!block) return false;
    if (block.phase !== 'settling' || block.expires > now()) return true;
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
  function blockApi(id, write, { confirm, quarantine = false } = {}) {
    if (!quarantine && apiBlocks.get(id)?.quarantine) return;
    invalidation++;
    materials.delete(id);
    const block = { phase: 'pending', started: now(), nextCheck: now(), confirm, quarantine };
    apiBlocks.set(id, block);
    const settle = () => {
      if (apiBlocks.get(id) !== block) return;
      block.phase = 'settling';
      block.expires = now() + RING_TTL_MS;
    };
    block.settle = settle;
    void Promise.resolve(write).then(settle, () => {
      if (apiBlocks.get(id) === block) block.phase = 'unconfirmed';
    });
  }

  function healthPersistence() {
    const result = { pending: 0, unconfirmed: 0, settling: 0 };
    for (const [id, block] of apiBlocks) {
      if (!apiBlocked(id)) continue;
      if (block.phase === 'pending' && now() - block.started >= KEY_HEALTH_WRITE_MS) block.phase = 'unconfirmed';
      result[block.phase]++;
    }
    return result;
  }

  async function reconcileHealth() {
    healthPersistence();
    const due = [...apiBlocks.values()]
      .filter(block => block.phase === 'unconfirmed' && block.confirm && block.nextCheck <= now())
      .sort((a, b) => a.nextCheck - b.nextCheck).slice(0, MATERIAL_REFRESH_BATCH);
    await Promise.allSettled(due.map(async block => {
      block.nextCheck = now() + API_REFRESH_MS;
      if (await boundKeyHealth(Promise.resolve().then(block.confirm), RECOVERY_READ_BUDGET_MS) === true) block.settle();
    }));
  }

  function lease(id, ttlMs) {
    if (isLeased(id) || apiBlocked(id)) return null;
    const token = `${now()}-${++counter}`;
    leases.set(id, { token, until: now() + ttlMs });
    lastUsed.set(id, now());
    return token;
  }

  function canReacquireForModel({ product, id, token }) {
    const entry = rings.get(product);
    return leases.get(id)?.token === token && isLeased(id) && !apiBlocked(id) &&
      Boolean(entry?.ids?.includes(id)) && entry.expires > now() && freshMaterial(id) !== null;
  }

  function release(id, token) {
    if (leases.get(id)?.token === token) leases.delete(id);
  }

  async function readMaterial(id) {
    if (apiBlocked(id)) return null;
    const startEpoch = invalidation;
    const key = await loadMaterial(id);
    // The DB lookup may have started before a key was dropped. Never repopulate from that snapshot.
    if (startEpoch !== invalidation || apiBlocked(id)) return null;
    if (typeof key !== 'string' || key.length === 0) { materials.delete(id); return null; }
    materials.set(id, { key, expires: now() + MATERIAL_TTL_MS });
    return key;
  }

  /** A cold legacy fast-path miss may read MongoDB. */
  async function material(id) {
    return apiBlocked(id) ? null : freshMaterial(id) ?? readMaterial(id);
  }

  function refreshApi() {
    if (hydratingApi) return hydratingApi;
    async function hydrate() {
      purgeExpired();
      await reconcileHealth();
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
    if (!apiBlocks.has(id)) blockApi(id, Promise.resolve());
    lastUsed.delete(id);
    for (const entry of rings.values()) if (entry.ids) entry.ids = entry.ids.filter(other => other !== id);
  }

  return { select, selectCached, lease, release, canReacquireForModel, material, cachedMaterial, blockApi, refreshApi, drop, ids, healthPersistence, reconcileHealth };
}

export const keyRing = createKeyRing();

export function startApiKeyRingRefresh({ refresh = keyRing.refreshApi, reconcile = keyRing.reconcileHealth, warmApi = true } = {}) {
  const tick = () => {
    void reconcile().catch(() => {});
    if (warmApi) void refresh().catch(() => {});
  };
  tick();
  const timer = setInterval(tick, API_REFRESH_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
