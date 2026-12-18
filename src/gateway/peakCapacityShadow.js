const HOUR = 3600000;
const DAYS = 7;
const MIN = 30;
const MAX = 100000;
const EDGES = [100, 250, 500, 1000, 2000, 4000, 8000, 16000, 32000, 64000, 180000, 600000, HOUR, 86400000];
const CAPACITY_SPACING = 10 * 60000;

export function createPeakCapacityShadow({ now = Date.now } = {}) {
  const bins = new Map();
  function rowAt(t) {
    const hour = Math.floor(t / HOUR);
    for (const key of bins.keys()) if (key < hour - DAYS * 24 || key > hour) bins.delete(key);
    if (!bins.has(hour)) bins.set(hour, { waits: 0, hist: EDGES.map(() => 0), occupancy: [], lastProbe: null });
    return bins.get(hour);
  }
  function p95(bin) {
    if (!bin || bin.waits < MIN) return null;
    let count = 0;
    return EDGES.find((_edge, i) => (count += bin.hist[i]) >= bin.waits * .95);
  }
  function dayPair(hour) {
    const busy = bins.get(hour), previous = bins.get(hour - 1);
    const wait = p95(busy), baseline = p95(previous);
    if (wait === null || baseline === null || busy.occupancy.length < 3) return null;
    const ratios = [...busy.occupancy].sort((a, b) => a - b);
    return { wait, baseline, occupancy: ratios[Math.floor(ratios.length / 2)], samples: Math.min(busy.waits, previous.waits) };
  }
  return {
    batchWait(elapsed) {
      if (!Number.isSafeInteger(elapsed) || elapsed < 0 || elapsed > EDGES.at(-1)) return;
      const row = rowAt(now());
      if (row.waits >= MAX) return;
      row.waits++;
      row.hist[EDGES.findIndex(ms => ms >= elapsed)]++;
    },
    pool(counts) {
      const active = counts?.active, leased = counts?.leased;
      if (!Number.isSafeInteger(active) || !Number.isSafeInteger(leased) || active < 1 || leased < 0 || leased > active) return;
      const t = now(), row = rowAt(t);
      if (row.lastProbe !== null && t - row.lastProbe < CAPACITY_SPACING || row.occupancy.length >= 6) return;
      row.lastProbe = t;
      row.occupancy.push(leased / active);
    },
    snapshot() {
      const observedAt = now(), hour = Math.floor(observedAt / HOUR) - 1;
      const current = dayPair(hour);
      if (!current) return null;
      const pairs = Array.from({ length: DAYS }, (_, offset) => dayPair(hour - 24 * offset)).filter(Boolean);
      if (pairs.length < 3) return null;
      const repeatedPeakDays = pairs.filter(row => row.wait >= 1000 && row.wait >= 1.5 * row.baseline && row.occupancy >= .8).length;
      return { id: 31, observedAt, samples: current.samples, stats: { repeatedPeakDays, peakQueueP95Ms: current.wait,
        baselineQueueP95Ms: current.baseline, poolUtilization: current.occupancy } };
    },
  };
}

export const peakCapacityShadow = createPeakCapacityShadow();
