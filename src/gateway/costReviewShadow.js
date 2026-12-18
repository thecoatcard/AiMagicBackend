const LIMIT = 200;
const MIN = 30;
const FRESH_PRICES = 24 * 60 * 60000;

function accept(rows) {
  if (!Array.isArray(rows) || rows.length > LIMIT) return null;
  const results = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Object.keys(row).some(k => !['fixture', 'outcome', 'latencyMs', 'attemptsMicros'].includes(k)) ||
        !Number.isInteger(row.fixture) || row.fixture < 1 || row.fixture > LIMIT || results.has(row.fixture) ||
        !['complete', 'failed'].includes(row.outcome) || !Array.isArray(row.attemptsMicros) || row.attemptsMicros.length < 1 ||
        row.attemptsMicros.length > 12 || !row.attemptsMicros.every(cost => Number.isSafeInteger(cost) && cost >= 0 && cost <= 1e9) ||
        (row.outcome === 'complete' && (!Number.isSafeInteger(row.latencyMs) || row.latencyMs < 0 || row.latencyMs > 600000)) ||
        (row.outcome !== 'complete' && row.latencyMs !== undefined)) return null;
    results.set(row.fixture, row);
  }
  return results;
}

export function normalizeCostReview(input, { now = Date.now } = {}) {
  const instant = now();
  if (!input || typeof input !== 'object' || Object.keys(input).some(key => ![
    'observedAt', 'pricingAsOf', 'currency', 'latencyTargetMs', 'candidate', 'incumbent',
  ].includes(key)) || typeof input.currency !== 'string' || !/^[A-Z]{3}$/.test(input.currency) ||
      !Number.isSafeInteger(input.observedAt) || input.observedAt > instant || !Number.isSafeInteger(input.pricingAsOf) ||
      input.pricingAsOf > input.observedAt || !Number.isSafeInteger(input.latencyTargetMs) || input.latencyTargetMs < 1 ||
      input.latencyTargetMs > 600000) return null;
  const candidate = accept(input.candidate), incumbent = accept(input.incumbent);
  if (!candidate || !incumbent || candidate.size !== incumbent.size || [...candidate.keys()].some(id => !incumbent.has(id))) return null;
  const insufficient = { id: 32, observedAt: input.observedAt, samples: 0, stats: {} };
  if (candidate.size < MIN || instant - input.pricingAsOf > FRESH_PRICES || instant - input.observedAt > 900000) return insufficient;
  function summarize(arm) {
    let cost = 0;
    const latencies = [];
    for (const row of arm.values()) {
      cost += row.attemptsMicros.reduce((sum, micros) => sum + micros, 0);
      if (row.outcome === 'complete') latencies.push(row.latencyMs);
    }
    if (latencies.length < 10) return null;
    latencies.sort((a, b) => a - b);
    return { perSuccess: cost / latencies.length, successRate: latencies.length / arm.size,
      p95: latencies[Math.ceil(latencies.length * .95) - 1] };
  }
  const c = summarize(candidate), i = summarize(incumbent);
  if (!c || !i) return insufficient;
  return { id: 32, observedAt: input.observedAt, samples: candidate.size, stats: {
    candidateUnitCost: c.perSuccess, incumbentUnitCost: i.perSuccess,
    candidateSuccessRate: c.successRate, incumbentSuccessRate: i.successRate,
    candidateP95Ms: c.p95, latencyTargetMs: input.latencyTargetMs,
  } };
}
