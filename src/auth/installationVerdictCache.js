/** One bounded local cache for verdicts loaded from any trusted cache tier. */
export function createInstallationVerdictCache({ maxEntries, ttlMs, now = Date.now }) {
  const rows = new Map();
  return {
    get(key) {
      const hit = rows.get(key);
      if (!hit) return undefined;
      if (hit.expires <= now()) {
        rows.delete(key);
        return undefined;
      }
      return hit.result;
    },
    set(key, result) {
      const ttl = ttlMs();
      if (!Number.isFinite(ttl) || ttl <= 0) return;
      const time = now();
      rows.delete(key);
      rows.set(key, { result, expires: time + ttl });
      // Expire old entries opportunistically and enforce the cap regardless of origin.
      while (rows.size) {
        const [oldest, entry] = rows.entries().next().value;
        if (rows.size <= maxEntries && entry.expires > time) break;
        rows.delete(oldest);
      }
    },
    delete(key) { rows.delete(key); },
    clear() { rows.clear(); },
  };
}
