const WINDOW = 5 * 60_000;
const MIN = 30;
const MAX = 100_000;

export function classifyBatchRetryOutcome(result) {
  if (!result || typeof result !== 'object') return 'unknown';
  if (typeof result.error === 'string' && result.error.length > 0) return 'failed';
  if (result.error != null) return 'unknown';
  if (typeof result.request_id === 'string' && typeof result.text === 'string') return 'succeeded';
  return 'unknown';
}

export function createBatchRetryShadow({ now = Date.now } = {}) {
  const windows = new Map();
  return {
    observe({ attemptsMade, allowedAttempts, outcome }) {
      if (!Number.isInteger(attemptsMade) || attemptsMade < 0 || !Number.isInteger(allowedAttempts) ||
          allowedAttempts < 1 || allowedAttempts > 10 || attemptsMade >= allowedAttempts ||
          !['succeeded', 'failed', 'unknown'].includes(outcome)) return;
      const w = Math.floor(now() / WINDOW);
      for (const key of windows.keys()) if (key < w - 1 || key > w) windows.delete(key);
      if (!windows.has(w)) windows.set(w, { count: 0, retries: 0, last: 0, lastKnown: 0, lastSucceeded: 0 });
      const row = windows.get(w);
      if (row.count >= MAX) return;
      row.count++;
      if (attemptsMade <= 0) return;
      row.retries++;
      if (attemptsMade !== allowedAttempts - 1) return;
      row.last++;
      if (outcome !== 'unknown') row.lastKnown++;
      if (outcome === 'succeeded') row.lastSucceeded++;
    },
    snapshot() {
      const observedAt = now();
      const w = Math.floor(observedAt / WINDOW);
      const row = windows.get(w), prior = windows.get(w - 1);
      if ([row, prior].some(entry => !entry || entry.lastKnown < MIN || entry.lastKnown < entry.last * .9)) return null;
      return { id: 15, observedAt, samples: Math.min(row.lastKnown, prior.lastKnown), stats: {
        finalRetrySuccessRate: row.lastSucceeded / row.lastKnown,
        baselineFinalRetrySuccessRate: prior.lastSucceeded / prior.lastKnown,
        retryShare: row.retries / row.count,
      } };
    },
  };
}

export const batchRetryShadow = createBatchRetryShadow();
