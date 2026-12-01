import { getActiveCredentialMaterial, listActiveGatewayCredentialIds, quarantineCredential } from '../db/credentials.js';
import { classifyProviderError, PROVIDER_ERROR_CLASS as C, readErrorBody } from './providerErrors.js';

const MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1';
const DEAD = new Set([C.KEY_LEAKED, C.KEY_PERMISSION, C.KEY_INVALID]);
const CONCURRENCY = 4;
const PROBE_TIMEOUT_MS = 10_000;

// A models list call costs no quota. Returns a provider error label, or null when the key works or the
// answer proves nothing (5xx, network, 429).
async function probeKey(key, fetchImpl) {
  const response = await fetchImpl(MODELS_URL, {
    headers: { 'x-goog-api-key': key },
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (response.ok) return null;
  let data = null;
  try { data = await response.json(); } catch { /* label comes from the status alone */ }
  return classifyProviderError(response.status, data);
}

/**
 * Checks every active platform key once and quarantines the ones Google says are dead (leaked, invalid
 * or disabled). Counts only are returned. A key is never removed on a 5xx, a network error or a 429.
 */
export async function sweepGatewayKeyHealth({
  listIds = listActiveGatewayCredentialIds,
  getMaterial = getActiveCredentialMaterial,
  quarantine = quarantineCredential,
  fetchImpl = fetch,
} = {}) {
  const ids = await listIds();
  const counts = { checked: 0, healthy: 0, quarantined: 0, skipped: 0 };
  const queue = [...ids];
  async function worker() {
    for (let id = queue.shift(); id; id = queue.shift()) {
      counts.checked++;
      try {
        const key = await getMaterial(id);
        if (typeof key !== 'string' || !key) { counts.skipped++; continue; }
        const label = await probeKey(key, fetchImpl);
        if (label && DEAD.has(label)) {
          await quarantine(id, `sweep_${label.toLowerCase()}`);
          counts.quarantined++;
        } else if (label === null) {
          counts.healthy++;
        } else {
          counts.skipped++;
        }
      } catch {
        counts.skipped++;
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return counts;
}

/** Runs one sweep now and then every `everyMs`. Returns a stop function. */
export function startGatewayKeyHealthSweep({ everyMs = 30 * 60_000, onReport = () => {}, sweep = sweepGatewayKeyHealth } = {}) {
  const run = () => sweep().then(onReport, () => {});
  void run();
  const timer = setInterval(run, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
