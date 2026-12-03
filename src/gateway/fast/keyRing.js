// In-process provider key ring for the fast path. The request path never reads the database:
// key ids are refreshed in the background, leases are kept in memory, and the decrypted key
// is cached for a short time. One instance owns the keys, so an in-process lease is exclusive.
import { getActiveCredentialMaterial, listSelectableGatewayCredentialIds } from '../../db/credentials.js';

const RING_TTL_MS = 30_000;
const MATERIAL_TTL_MS = 5 * 60_000;

export function createKeyRing({
  listIds = listSelectableGatewayCredentialIds,
  loadMaterial = getActiveCredentialMaterial,
  now = Date.now,
} = {}) {
  const rings = new Map(); // product -> { ids, expires, loading }
  const leases = new Map(); // credentialId -> { token, until }
  const lastUsed = new Map(); // credentialId -> ms
  const materials = new Map(); // credentialId -> { key, expires }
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

  /** Picks the least recently used key that is free and not excluded. Null when none is free. */
  async function select({ product, excludeIds = [] }) {
    const skip = new Set(excludeIds.map(id => id.toLowerCase()));
    let best = null;
    for (const id of await ids(product)) {
      if (skip.has(id) || isLeased(id)) continue;
      if (best === null || (lastUsed.get(id) ?? 0) < (lastUsed.get(best) ?? 0)) best = id;
    }
    return best;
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

  /** Decrypted key, cached for a few minutes. Only a cold miss reads the database. */
  async function material(id) {
    const hit = materials.get(id);
    if (hit && hit.expires > now()) return hit.key;
    const key = await loadMaterial(id);
    if (typeof key !== 'string' || key.length === 0) { materials.delete(id); return null; }
    materials.set(id, { key, expires: now() + MATERIAL_TTL_MS });
    return key;
  }

  /** Takes a key out at once, for example after the provider said it is leaked or invalid. */
  function drop(id) {
    materials.delete(id);
    for (const entry of rings.values()) if (entry.ids) entry.ids = entry.ids.filter(other => other !== id);
  }

  return { select, lease, release, material, drop, ids };
}

export const keyRing = createKeyRing();
