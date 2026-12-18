const WINDOW = 15 * 60_000;
const MIN = 30;
const MAX = 100_000;

export function createRetrievalEfficiencyShadow({ now = Date.now } = {}) {
  const rows = new Map();
  return {
    observe(event) {
      if (!['embedding_requested', 'retrieval_hit', 'retrieval_miss'].includes(event)) return;
      const w = Math.floor(now() / WINDOW);
      for (const key of rows.keys()) if (key < w - 1 || key > w) rows.delete(key);
      if (!rows.has(w)) rows.set(w, { embedding_requested: 0, retrieval_hit: 0, retrieval_miss: 0 });
      const row = rows.get(w);
      row[event] = Math.min(row[event] + 1, MAX);
    },
    snapshot() {
      const observedAt = now(), w = Math.floor(observedAt / WINDOW);
      const current = rows.get(w), prior = rows.get(w - 1);
      const known = row => row?.retrieval_hit + row?.retrieval_miss;
      if ([current, prior].some(row => !row || row.embedding_requested < MIN || known(row) < MIN ||
          known(row) < row.embedding_requested * .8 || known(row) > row.embedding_requested)) return null;
      return { id: 33, observedAt, samples: Math.min(current.embedding_requested, prior.embedding_requested), stats: {
        embeddingCalls: current.embedding_requested, baselineEmbeddingCalls: prior.embedding_requested,
        retrievalHits: current.retrieval_hit, baselineRetrievalHits: prior.retrieval_hit,
      } };
    },
  };
}

export const retrievalEfficiencyShadow = createRetrievalEfficiencyShadow();

// No prompt, account, key, or stored snippet crosses this interface.
export function observeRetrievalEfficiency(enabled, event, shadow = retrievalEfficiencyShadow) {
  try { if (enabled) shadow.observe(event); } catch { /* Advisory only. */ }
}
