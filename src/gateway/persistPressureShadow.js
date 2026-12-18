const WINDOW = 15 * 60_000;
const FRESH = 7 * 60_000;
const MIN_SAMPLES = 30;
const MAX = 100_000;
const EDGES = [10, 25, 50, 100, 250, 500, 1000, 2000, 4000, 8000, 16000, 32000, 60_000, 600_000];
const PROBE_SPACING_MS = 60_000;

export function createPersistPressureShadow({ now = Date.now } = {}) {
  const rows = new Map();
  function rowAt(t) {
    const slot = Math.floor(t / WINDOW);
    for (const k of rows.keys()) if (k < slot - 1 || k > slot) rows.delete(k);
    if (!rows.has(slot)) rows.set(slot, { writes: 0, failed: 0, durations: EDGES.map(() => 0), probes: 0,
      pending: null, measuredAt: 0 });
    return rows.get(slot);
  }
  function p95(row) {
    let n = 0;
    return EDGES.find((edge, i) => (n += row.durations[i]) >= .95 * row.writes);
  }
  return {
    pending(count) {
      // Invalidate the last count on a failed probe. Unknown is never zero or stale success.
      const time = now(), row = rowAt(time);
      if (!Number.isSafeInteger(count) || count < 0) { row.pending = null; row.probes = 0; return; }
      if (row.probes === 0 || time - row.measuredAt >= PROBE_SPACING_MS) row.probes++;
      row.pending = count;
      row.measuredAt = time;
    },
    write(elapsedMs, succeeded) {
      const row = rowAt(now());
      if (succeeded === false) { row.failed = Math.min(MAX, row.failed + 1); return; }
      if (succeeded !== true || row.writes >= MAX || !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > EDGES.at(-1)) return;
      row.writes++;
      row.durations[EDGES.findIndex(edge => elapsedMs <= edge)]++;
    },
    snapshot() {
      const observedAt = now(), slot = Math.floor(observedAt / WINDOW);
      const current = rows.get(slot), previous = rows.get(slot - 1);
      if ([current, previous].some(row => !row || row.pending === null || row.probes < 2 || row.writes < MIN_SAMPLES ||
          row.failed / (row.writes + row.failed) >= .05) || observedAt - current.measuredAt > FRESH) return null;
      return { id: 16, observedAt, samples: Math.min(current.writes, previous.writes), stats: {
        pending: current.pending, baselinePending: previous.pending, storageP95Ms: p95(current), baselineStorageP95Ms: p95(previous),
      } };
    },
  };
}

export const persistPressureShadow = createPersistPressureShadow();
