import { getDb } from '../db/client.js';
import { GATEWAY_CAPABILITY_PROFILES } from './capabilityPolicy.js';
import { mergeLiveProfiles } from './liveProfiles.js';

const profiles = mergeLiveProfiles(GATEWAY_CAPABILITY_PROFILES);
const WIDTH = 15 * 60_000;
const SETTLE = 5 * 60_000;
const MAX_AGE = 24 * 60 * 60_000;
const MAX_EVENTS = 5000;
const MIN_SAMPLES = 30;
const RELEASE_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function validateReleaseCohortQuery(query, { now = Date.now } = {}) {
  if (!query || typeof query.product !== 'string' || !Object.hasOwn(profiles, query.product) ||
      typeof query.operation !== 'string' || !Object.hasOwn(profiles[query.product], query.operation) ||
      typeof query.release_at !== 'string' || !RELEASE_ISO.test(query.release_at)) return { status: 'invalid' };
  const instant = now(), released = new Date(query.release_at);
  if (!Number.isFinite(released.getTime()) || released.toISOString() !== query.release_at || released.getTime() > instant) return { status: 'invalid' };
  if (instant - released.getTime() < WIDTH + SETTLE || instant - released.getTime() > MAX_AGE) return { status: 'insufficient_evidence' };
  return { status: 'ready', product: query.product, operation: query.operation, observedAt: instant,
    start: new Date(released.getTime() - WIDTH), released, end: new Date(released.getTime() + WIDTH) };
}

async function aggregateFinalUsage({ product, operation, start, end, released }, maxEvents = MAX_EVENTS) {
  const db = await getDb();
  return db.collection('gateway_usage_events').aggregate([
    { $match: {
      product, operation, occurred_at: { $gte: start, $lt: end },
      status: { $in: ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNRESOLVED'] },
      retry_planned: { $ne: true }, request_id: { $type: 'string', $ne: '' },
    } },
    { $sort: { occurred_at: -1, _id: -1 } },
    { $limit: maxEvents + 1 },
    { $facet: {
      scan: [{ $count: 'matched' }],
      grouped: [
        { $group: { _id: '$request_id', status: { $first: '$status' }, at: { $first: '$occurred_at' } } },
        { $group: {
          _id: { $cond: [{ $lt: ['$at', released] }, 'prior', 'current'] },
          count: { $sum: 1 }, unresolved: { $sum: { $cond: [{ $eq: ['$status', 'UNRESOLVED'] }, 1, 0] } },
          failed: { $sum: { $cond: [{ $eq: ['$status', 'FAILED'] }, 1, 0] } },
          cancelled: { $sum: { $cond: [{ $eq: ['$status', 'CANCELLED'] }, 1, 0] } },
        } },
      ],
    } },
  ], { maxTimeMS: 900 }).toArray();
}

async function readFinalCohortCounts(scope, aggregate, maxEvents) {
  if (scope?.status !== 'ready') return null;
  const rows = await aggregate(scope, maxEvents);
  const value = Array.isArray(rows) ? rows[0] : null;
  const matched = value?.scan?.[0]?.matched;
  if (!Number.isSafeInteger(matched) || matched < MIN_SAMPLES * 2 || matched > maxEvents ||
      !Array.isArray(value.grouped) || value.grouped.length !== 2) return null;
  const cohorts = new Map();
  for (const row of value.grouped) {
    if (!['prior', 'current'].includes(row?._id) || cohorts.has(row._id) ||
        !Number.isSafeInteger(row.count) || row.count < MIN_SAMPLES ||
        !Number.isSafeInteger(row.unresolved) || row.unresolved < 0 || row.unresolved > row.count) return null;
    cohorts.set(row._id, row);
  }
  const prior = cohorts.get('prior'), current = cohorts.get('current');
  if (prior.count + current.count > matched) return null;
  return { prior, current };
}

export async function readReleaseCohortSnapshot(scope, { aggregate = aggregateFinalUsage } = {}) {
  const cohorts = await readFinalCohortCounts(scope, aggregate, MAX_EVENTS);
  if (!cohorts) return null;
  const { prior, current } = cohorts;
  return { id: 18, observedAt: scope.observedAt, samples: Math.min(current.count, prior.count), stats: {
    cohortUnresolvedRate: current.unresolved / current.count, baselineUnresolvedRate: prior.unresolved / prior.count, recentRelease: true,
  } };
}

export function validateRegressionImpactQuery(query, { now = Date.now } = {}) {
  const instant = now();
  return validateReleaseCohortQuery({ product: query?.product, operation: query?.operation,
    release_at: new Date(instant - WIDTH - SETTLE).toISOString() }, { now: () => instant });
}

export async function readRegressionImpactSnapshot(scope, { aggregate = aggregateFinalUsage } = {}) {
  const cohorts = await readFinalCohortCounts(scope, aggregate, 20000);
  if (!cohorts) return null;
  const eligible = row => {
    if (![row.failed, row.cancelled].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    const measured = row.count - row.cancelled - row.unresolved;
    if (measured < MIN_SAMPLES || measured < row.count * .8 || row.failed > measured) return null;
    return { measured, rate: row.failed / measured };
  };
  const prior = eligible(cohorts.prior), current = eligible(cohorts.current);
  if (!prior || !current) return null;
  return { id: 26, observedAt: scope.observedAt, samples: Math.min(prior.measured, current.measured), stats: {
    affectedRequests: current.measured, baselineFailureRate: prior.rate, cohortFailureRate: current.rate,
  } };
}
