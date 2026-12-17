// Small process-local diagnostic, not evidence of durable cross-replica completeness.
const MINUTE_MS = 60_000;
const MINUTES = 15;
const buckets = new Array(MINUTES);

export function observeLegacySuccessWriteFailure(now = Date.now()) {
  const minute = Math.floor(now / MINUTE_MS);
  const index = minute % MINUTES;
  const previous = buckets[index];
  buckets[index] = {
    minute,
    count: previous?.minute === minute ? Math.min(previous.count + 1, Number.MAX_SAFE_INTEGER) : 1,
  };
}

export function recentLegacyUsageCoverage(now = Date.now()) {
  const minute = Math.floor(now / MINUTE_MS);
  const count = buckets.reduce((sum, bucket) => bucket.minute <= minute && bucket.minute > minute - MINUTES
    ? Math.min(sum + bucket.count, Number.MAX_SAFE_INTEGER) : sum, 0);
  return {
    scope: 'this_process_only',
    window_minutes: MINUTES,
    state: count ? 'possibly_incomplete' : 'unknown',
    observed_failed_success_writes: count,
  };
}
