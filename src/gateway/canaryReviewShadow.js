const LIMIT = 200;
const MIN = 30;
const OUTCOMES = new Set(['complete', 'empty', 'failed', 'unknown']);

function accept(rows) {
  if (!Array.isArray(rows) || rows.length > LIMIT) return null;
  const exact = new Map();
  for (const row of rows) {
    if (!row || Object.keys(row).some(k => !['fixture', 'outcome', 'latencyMs'].includes(k)) ||
        !Number.isInteger(row.fixture) || row.fixture < 1 || row.fixture > LIMIT || exact.has(row.fixture) ||
        !OUTCOMES.has(row.outcome) || (row.outcome === 'complete' && (!Number.isSafeInteger(row.latencyMs) ||
          row.latencyMs < 0 || row.latencyMs > 600000)) ||
        (row.outcome !== 'complete' && row.latencyMs !== undefined)) return null;
    exact.set(row.fixture, row);
  }
  return exact;
}

export function canaryReviewSnapshot(input, { now = Date.now } = {}) {
  if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['observedAt', 'baseline', 'canary'].includes(key)) ||
      !Number.isSafeInteger(input.observedAt) || input.observedAt > now()) return null;
  const baseline = accept(input.baseline), canary = accept(input.canary);
  if (!baseline || !canary || baseline.size !== canary.size || [...baseline.keys()].some(n => !canary.has(n))) return null;
  const comparable = [...baseline.keys()].filter(n => baseline.get(n).outcome !== 'unknown' && canary.get(n).outcome !== 'unknown');
  if (comparable.length < MIN || comparable.length < baseline.size * .9) {
    return { id: 28, observedAt: input.observedAt, samples: 0, stats: {} };
  }
  const pairedMs = side => comparable.filter(n => baseline.get(n).outcome === 'complete' && canary.get(n).outcome === 'complete')
    .map(n => side.get(n).latencyMs).sort((a, b) => a - b);
  const matchedBaseline = pairedMs(baseline), matchedCanary = pairedMs(canary);
  if (matchedBaseline.length < 10 || now() - input.observedAt > 900000) return { id: 28, observedAt: input.observedAt, samples: 0, stats: {} };
  const median = values => values[Math.floor((values.length - 1) / 2)];
  const emptyShare = side => comparable.filter(n => side.get(n).outcome === 'empty').length / comparable.length;
  return { id: 28, observedAt: input.observedAt, samples: comparable.length, stats: {
    baselineMedianMs: median(matchedBaseline), canaryMedianMs: median(matchedCanary),
    baselineEmptyRate: emptyShare(baseline), canaryEmptyRate: emptyShare(canary),
  } };
}
