// Observation only: a slow credential store operation is not proof of a wait
// for a lease. Require repeated preferred-credential misses as corroboration.
const WINDOW_MS = 5 * 60_000;
const PRODUCTS = ['flow', 'web'];
const MIN = 30;
const EDGES = [5, 10, 25, 50, 100, 250, 500, 1000, 2000, 5000, 10000, 30000, 120000, 600000];
const MAX_BUCKET = 100_000;
const hist = () => Array(EDGES.length).fill(0);
function add(histogram, duration) {
  if (!Number.isFinite(duration) || duration < 0 || duration > EDGES.at(-1)) return false;
  histogram[EDGES.findIndex(ms => duration <= ms)]++;
  return true;
}
function p95(histogram, count) {
  const target = Math.ceil(count * .95);
  let found = 0;
  for (let i = 0; i < EDGES.length; i++) {
    found += histogram[i];
    if (found >= target) return EDGES[i];
  }
  return null;
}

export function createSharedPoolShadow({ now = Date.now } = {}) {
  const buckets = new Map();
  function bucket(product) {
    if (!PRODUCTS.includes(product)) return null;
    const slot = Math.floor(now() / WINDOW_MS);
    for (const window of buckets.keys()) if (window < slot - 1 || window > slot) buckets.delete(window);
    if (!buckets.has(slot)) buckets.set(slot, new Map());
    const products = buckets.get(slot);
    if (!products.has(product)) products.set(product, { lease: hist(), dispatch: hist(), misses: 0, errors: 0, leaseCount: 0, dispatchCount: 0 });
    return products.get(product);
  }
  return {
    lease(product, { elapsedMs, attemptedPreferred, missedPreferred, databaseError }) {
      const row = bucket(product);
      if (!row) return;
      if (databaseError) { row.errors = Math.min(row.errors + 1, MAX_BUCKET); return; }
      if (attemptedPreferred && row.leaseCount < MAX_BUCKET && add(row.lease, elapsedMs)) {
        row.leaseCount++;
        if (missedPreferred) row.misses++;
      }
    },
    dispatch(product, elapsedMs) {
      const row = bucket(product);
      if (row && row.dispatchCount < MAX_BUCKET && add(row.dispatch, elapsedMs)) row.dispatchCount++;
    },
    snapshot() {
      const instant = now();
      const slot = Math.floor(instant / WINDOW_MS);
      const current = PRODUCTS.map(product => buckets.get(slot)?.get(product));
      const previous = PRODUCTS.map(product => buckets.get(slot - 1)?.get(product));
      if ([...current, ...previous].some(row => !row || row.leaseCount < MIN || row.dispatchCount < MIN)) return null;
      const lease = rows => rows.map(row => p95(row.lease, row.leaseCount));
      const dispatch = rows => Math.max(...rows.map(row => p95(row.dispatch, row.dispatchCount)));
      const healthyStore = current.every(row => row.errors / (row.leaseCount + row.errors) < .05);
      const evidence = healthyStore &&
        current.every((row, i) => row.misses / row.leaseCount >= .1 &&
          row.misses / row.leaseCount - previous[i].misses / previous[i].leaseCount >= .05 - Number.EPSILON);
      const [flowLeaseWaitP95Ms, webLeaseWaitP95Ms] = lease(current);
      const baselineLeaseWaitP95Ms = Math.max(...lease(previous));
      const providerP95Ms = dispatch(current), baselineProviderP95Ms = dispatch(previous);
      return {
        snapshot: { id: 10, observedAt: instant, samples: Math.min(...[...current, ...previous].flatMap(row => [row.leaseCount, row.dispatchCount])),
          stats: { flowLeaseWaitP95Ms, webLeaseWaitP95Ms, baselineLeaseWaitP95Ms, providerP95Ms, baselineProviderP95Ms } },
        evidence,
        reason: !healthyStore ? 'credential_store_errors' : !evidence ? 'no_shared_miss_increase' : 'corroborated',
      };
    },
  };
}
export const sharedPoolShadow = createSharedPoolShadow();
