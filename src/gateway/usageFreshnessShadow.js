import { createHash } from 'node:crypto';

const WINDOW = 15 * 60_000;
const FRESH = 7 * 60_000;
const MIN = 30;
const MAX = 15000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function matchedObservations(row) {
  let count = 0;
  for (const id of row.durable) if (row.queued.has(id)) count++;
  return count;
}

export function createUsageFreshnessShadow({ now = Date.now } = {}) {
  const windows = new Map();
  function current(t) {
    const w = Math.floor(t / WINDOW);
    for (const k of windows.keys()) if (k < w - 1 || k > w) windows.delete(k);
    if (!windows.has(w)) windows.set(w, { queued: new Set(), durable: new Set(), lag: null, lagAt: 0, overflow: false });
    return windows.get(w);
  }
  return {
    observe(stage, request) {
      if ((stage !== 'queued' && stage !== 'durable') || typeof request !== 'string' || !uuid.test(request)) return;
      const row = current(now());
      const key = createHash('sha256').update(request.toLowerCase()).digest('base64url');
      if ([...windows.values()].some(window => window[stage].has(key))) return;
      if (row[stage].size >= MAX) { row.overflow = true; return; }
      row[stage].add(key);
    },
    lag(ms) {
      const at = now(), row = current(at);
      row.lag = Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
      row.lagAt = at;
    },
    snapshot() {
      const observedAt = now(), w = Math.floor(observedAt / WINDOW);
      const current = windows.get(w), prior = windows.get(w - 1);
      if ([current, prior].some(row => !row || row.overflow || row.queued.size < MIN || row.durable.size < MIN || row.lag === null) ||
          observedAt - current.lagAt > FRESH) return null;
      // Old requests may persist in a later window. Only matching IDs count
      // toward the dashboard tally for a queued cohort in this window.
      const matched = matchedObservations(current);
      const baselineMatched = matchedObservations(prior);
      if (matched < MIN || baselineMatched < MIN) return null;
      return { id: 19, observedAt, samples: Math.min(matched, baselineMatched), stats: {
        logicalRequests: current.queued.size, baselineLogicalRequests: prior.queued.size,
        dashboardRequests: matched, baselineDashboardRequests: baselineMatched,
        persistLagMs: current.lag, baselinePersistLagMs: prior.lag,
      } };
    },
  };
}

const OLDEST_ENTRY_ONLY = `
local oldest = redis.call('XRANGE', KEYS[1], '-', '+', 'COUNT', 1)
if #oldest == 0 then return 0 end
return oldest[1][1]
`;

export async function readPersistAge(redis, stream, now = Date.now) {
  const id = await redis.eval(OLDEST_ENTRY_ONLY, 1, stream);
  if (id === 0) return 0;
  if (typeof id !== 'string' || !/^\d+-\d+$/.test(id)) return null;
  const millis = Number(id.split('-')[0]);
  const age = now() - millis;
  return Number.isSafeInteger(millis) && millis >= 0 && Number.isSafeInteger(age) && age >= 0 ? age : null;
}

export const usageFreshnessShadow = createUsageFreshnessShadow();
