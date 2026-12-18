const WINDOW = 5 * 60_000;
const MIN = 30;
const MAX = 100_000;
const LATENCY_EDGES = [100, 250, 500, 1000, 2000, 4000, 8000, 16000, 32000, 64000, 180000, 600000, 3_600_000, 86_400_000];

export function createBatchBacklogShadow({ now = Date.now } = {}) {
  const rows = new Map();
  function current() {
    const w = Math.floor(now() / WINDOW);
    for (const key of rows.keys()) if (key < w - 1 || key > w) rows.delete(key);
    if (!rows.has(w)) rows.set(w, { starts: 0, attempts: 0, limited: 0, wait: LATENCY_EDGES.map(() => 0) });
    return rows.get(w);
  }
  function waitP95(row) {
    let found = 0;
    const goal = Math.ceil(row.starts * .95);
    return LATENCY_EDGES.find((_edge, i) => (found += row.wait[i]) >= goal);
  }

  return {
    // Timestamp of enqueue to first worker start. Never a measure of how old jobs still waiting are.
    started(elapsed) {
      if (!Number.isSafeInteger(elapsed) || elapsed < 0 || elapsed > LATENCY_EDGES.at(-1)) return;
      const row = current();
      if (row.starts >= MAX) return;
      row.starts++;
      row.wait[LATENCY_EDGES.findIndex(edge => elapsed <= edge)]++;
      return Math.floor(now() / WINDOW);
    },
    firstProviderStatus(status, startedWindow = Math.floor(now() / WINDOW)) {
      if (startedWindow !== Math.floor(now() / WINDOW)) return;
      if (!Number.isInteger(status) || status < 200 || status > 599) return;
      const row = current();
      if (row.attempts >= MAX) return;
      row.attempts++;
      if (status === 429) row.limited++;
    },
    snapshot({ counts, paused, fleetConcurrency }) {
      const observedAt = now();
      const w = Math.floor(observedAt / WINDOW);
      const row = rows.get(w), prior = rows.get(w - 1);
      if (paused !== false || !Number.isSafeInteger(counts?.waiting) || counts.waiting < 1 ||
          !Number.isSafeInteger(counts?.active) || counts.active < 0 ||
          !row || !prior || Math.min(row.starts, row.attempts, prior.starts, prior.attempts) < MIN) return null;
      // Reject biased samples: some jobs never reach a measured provider response.
      if (row.attempts < row.starts * .8 || prior.attempts < prior.starts * .8) return null;
      const utilization = Number.isSafeInteger(fleetConcurrency) && fleetConcurrency > 0 && counts.active <= fleetConcurrency
        ? counts.active / fleetConcurrency : null;
      return { id: 13, observedAt, samples: Math.min(row.starts, row.attempts, prior.starts, prior.attempts),
        stats: { queueAgeMs: waitP95(row), baselineQueueAgeMs: waitP95(prior),
          providerLimitRate: row.limited / row.attempts, baselineProviderLimitRate: prior.limited / prior.attempts,
          workerUtilization: utilization } };
    },
  };
}

export const batchBacklogShadow = createBatchBacklogShadow();
