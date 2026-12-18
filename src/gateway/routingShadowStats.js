// Fixed-window aggregate observations for the local routing shadow comparison.
const WINDOW = 5 * 60_000;
const WINDOWS = 3;
const MAX_SERIES = 240;
const MAX_PER_BUCKET = 100_000;
const EDGES = [100, 250, 500, 1000, 2000, 4000, 8000, 16000, 32000, 64000, 180000, 600000];
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const ROUTE = /^[a-z][a-z0-9_]{0,79}$/;
export const SHADOW_MIN_SAMPLE = 30;
const resultTypes = ['ok', 'empty', 'limited', 'unavailable', 'other'];
const structuredFields = { valid: 'structuredValid', invalid: 'structuredInvalid', unverified: 'structuredUnverified' };
const documentFields = { completed: 'documentCompleted', timed_out: 'documentTimedOut' };
const countFields = [...resultTypes, 'samples', ...Object.values(structuredFields), ...Object.values(documentFields)];

function countLatency(hist, ms) {
  if (!Number.isFinite(ms) || ms < 0 || ms > EDGES.at(-1)) return;
  hist[EDGES.findIndex(edge => ms <= edge)]++;
}

function percentile(hist, q) {
  const count = hist.reduce((sum, value) => sum + value, 0);
  if (!count) return null;
  const target = Math.ceil(count * q);
  let found = 0;
  for (const [i, value] of hist.entries()) {
    found += value;
    if (found >= target) return EDGES[i];
  }
  return null;
}

function routeKey({ product, operation, kind }) {
  if (![product, operation, kind].every(id => typeof id === 'string' && ROUTE.test(id)) ||
      !['generate', 'stream'].includes(kind)) return null;
  return JSON.stringify([product, operation, kind]);
}

export function createRoutingShadowStats({ now = Date.now } = {}) {
  const routes = new Map();
  function key(route, model, attemptKind, shape, session) {
    const r = routeKey(route);
    return r && typeof model === 'string' && MODEL_ID.test(model) && ['primary', 'retry_empty', 'retry_limited', 'retry_unavailable', 'retry_other'].includes(attemptKind) &&
      Number.isInteger(shape) && shape >= 0 && shape < 64 ? JSON.stringify([r, model, attemptKind, shape, session ?? null]) : null;
  }
  return {
    observe(route, { model, attemptKind, shape, outcome, elapsedMs, firstTextMs, structuredOutcome, documentOutcome, session }) {
      const id = key(route, model, attemptKind, shape, session);
      const knownOutcome = resultTypes.includes(outcome);
      const docOutcomeKnown = Object.hasOwn(documentFields, documentOutcome);
      if (!id || (!knownOutcome && !docOutcomeKnown)) return;
      const slot = Math.floor(now() / WINDOW);
      let buckets = routes.get(id);
      if (!buckets) {
        if (routes.size >= MAX_SERIES) routes.delete(routes.keys().next().value);
        routes.set(id, buckets = new Map());
      }
      for (const stamp of buckets.keys()) if (stamp <= slot - WINDOWS || stamp > slot) buckets.delete(stamp);
      if (!buckets.has(slot)) buckets.set(slot, {
        ...Object.fromEntries(countFields.map(name => [name, 0])),
        total: Array(EDGES.length).fill(0), first: Array(EDGES.length).fill(0),
      });
      const bucket = buckets.get(slot);
      if (docOutcomeKnown && bucket.documentCompleted + bucket.documentTimedOut < MAX_PER_BUCKET) bucket[documentFields[documentOutcome]]++;
      if (!knownOutcome || bucket.samples >= MAX_PER_BUCKET) return;
      bucket.samples++;
      bucket[outcome]++;
      if ((shape & 4) && Object.hasOwn(structuredFields, structuredOutcome)) bucket[structuredFields[structuredOutcome]]++;
      if (outcome === 'ok') {
        countLatency(bucket.total, elapsedMs);
        countLatency(bucket.first, firstTextMs);
      }
    },
    snapshot(route, candidates, attemptKind, shape, session) {
      const slot = Math.floor(now() / WINDOW);
      return candidates.map(model => {
        const tally = Object.fromEntries(countFields.map(name => [name, 0]));
        const first = Array(EDGES.length).fill(0), total = Array(EDGES.length).fill(0);
        for (const [stamp, bucket] of routes.get(key(route, model, attemptKind, shape, session)) ?? []) {
          if (stamp <= slot - WINDOWS || stamp > slot) continue;
          for (const name of countFields) tally[name] += bucket[name];
          for (let i = 0; i < EDGES.length; i++) { first[i] += bucket.first[i]; total[i] += bucket.total[i]; }
        }
        const firstSamples = first.reduce((acc, n) => acc + n, 0);
        return { model, ...tally, successfulLatencyP95UpperMs: percentile(total, 0.95),
          firstTextSamples: firstSamples, firstTextP95UpperMs: percentile(first, 0.95) };
      });
    },
  };
}

export function shadowRoutingBaseline(route, rows) {
  if (rows.length < 2 || rows.some(row => row.samples < SHADOW_MIN_SAMPLE)) return null;
  const clean = /cleanup|command|chat/.test(route.operation);
  const useFirst = route.kind === 'stream' && rows.every(row => row.firstTextSamples >= SHADOW_MIN_SAMPLE);
  const score = row => {
    const success = row.ok / row.samples;
    const empty = row.empty / row.samples;
    const ms = useFirst ? row.firstTextP95UpperMs : row.successfulLatencyP95UpperMs;
    return (success * 100) - (empty * 100) - (Math.min(ms ?? 8000, 8000) / 8000) * (clean ? 20 : 8);
  };
  return [...rows].sort((a, b) => score(b) - score(a)).map(row => row.model);
}

export function classifyShadowProviderOutcome(result) {
  if (result?.status === 'SUCCEEDED') return result.finishReason === 'MAX_TOKENS' ? 'other' : 'ok';
  if (result?.retryReason === 'empty_text') return 'empty';
  if (result?.providerStatus === 429) return 'limited';
  if ([500, 502, 503, 504].includes(result?.providerStatus)) return 'unavailable';
  if (Number.isInteger(result?.providerStatus) && result.providerStatus >= 400) return 'other';
  // No provider verdict. Do not include cancelled requests or unconfirmed attempts.
  return null;
}

export function shadowRetryReason(status, reason) {
  if (reason === 'empty_text') return 'retry_empty';
  if (status === 429) return 'retry_limited';
  if ([500, 502, 503, 504].includes(status)) return 'retry_unavailable';
  return 'retry_other';
}
