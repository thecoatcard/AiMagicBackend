import { getDb } from '../db/client.js';
import { reportedCoatcardAppVersion } from './reportedAppVersion.js';
import { validateRegressionImpactQuery } from './releaseCohortShadow.js';

const LIMIT = 5000;
const MIN = 30;

export function validateBuildLatencyQuery(query, { now = Date.now } = {}) {
  const currentVersion = reportedCoatcardAppVersion('coatcard', query?.version);
  const priorVersion = reportedCoatcardAppVersion('coatcard', query?.baseline_version);
  if (!currentVersion || !priorVersion || currentVersion === priorVersion) return { status: 'invalid' };
  const scope = validateRegressionImpactQuery({ product: 'coatcard', operation: 'coatcard_live' }, { now });
  return { ...scope, currentVersion, priorVersion };
}

async function aggregateBuildLatency(scope) {
  const db = await getDb();
  return db.collection('gateway_usage_events').aggregate([
    { $match: { product: scope.product, operation: scope.operation, occurred_at: { $gte: scope.start, $lt: scope.end },
      retry_planned: { $ne: true }, request_id: { $type: 'string', $ne: '' },
      status: { $in: ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNRESOLVED'] } } },
    { $sort: { occurred_at: -1, _id: -1 } },
    { $limit: LIMIT + 1 },
    { $facet: {
      scan: [{ $count: 'matched' }],
      records: [
        { $group: { _id: '$request_id', at: { $first: '$occurred_at' }, version: { $first: '$reported_app_version' },
          latency: { $first: '$latency_ms' }, status: { $first: '$status' } } },
        { $match: { status: 'SUCCEEDED' } },
        { $project: { _id: 0, period: { $cond: [{ $lt: ['$at', scope.released] }, 'prior', 'current'] }, version: 1, latency: 1 } },
      ],
    } },
  ], { maxTimeMS: 900 }).toArray();
}

function summarize(rows) {
  const measured = rows.map(row => row.latency).filter(ms => Number.isSafeInteger(ms) && ms >= 0);
  if (measured.length < MIN || measured.length < rows.length * .8) return null;
  measured.sort((a, b) => a - b);
  return { count: measured.length, p95: measured[Math.ceil(measured.length * .95) - 1] };
}

export async function readBuildLatencySnapshot(scope, { aggregate = aggregateBuildLatency } = {}) {
  if (scope?.status !== 'ready') return null;
  const byWindow = await aggregate(scope);
  const result = Array.isArray(byWindow) ? byWindow[0] : null;
  const visited = result?.scan?.[0]?.matched;
  if (!Number.isSafeInteger(visited) || visited < 2 * MIN || visited > LIMIT || !Array.isArray(result.records) ||
      result.records.length > visited || result.records.some(row => !['prior', 'current'].includes(row?.period))) return null;
  const prior = result.records.filter(row => row.period === 'prior');
  const current = result.records.filter(row => row.period === 'current');
  const baselinePortfolio = summarize(prior), portfolio = summarize(current);
  const baselineCohort = summarize(prior.filter(row => row.version === scope.priorVersion));
  const cohort = summarize(current.filter(row => row.version === scope.currentVersion));
  if (![baselinePortfolio, portfolio, baselineCohort, cohort].every(Boolean)) return null;
  return { id: 27, observedAt: scope.observedAt, samples: Math.min(cohort.count, baselineCohort.count),
    stats: { cohortP95Ms: cohort.p95, baselineCohortP95Ms: baselineCohort.p95,
      portfolioP95Ms: portfolio.p95, baselinePortfolioP95Ms: baselinePortfolio.p95 } };
}
