import { listGatewayReconciliationCandidates } from '../db/admissions.js';
import { ensureGatewayExecutionIndexes } from './executionIndexes.js';
import { reconcileGatewayRequest } from './reconcileGatewayRequest.js';

const INTERVAL_MS = 30_000;
const PAGE_SIZE = 25;

/**
 * Recover only from durable terminal evidence. Requests without an event
 * remain fenced and visible for later settlement.
 */
export async function runGatewayReconciliationPage({ before, after, signal } = {}) {
  if (signal?.aborted) return { nextCursor: after ?? null, counts: {} };
  await ensureGatewayExecutionIndexes();
  const page = await listGatewayReconciliationCandidates({ before, after, limit: PAGE_SIZE });
  const counts = {};
  for (const requestId of page.requestIds) {
    if (signal?.aborted) return { nextCursor: after ?? null, counts };
    const { status } = await reconcileGatewayRequest(requestId);
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return { nextCursor: page.nextCursor, counts };
}

/** Schedule one bounded page at a time. Returns an asynchronous stop handle. */
export function startGatewayReconciliation({ onReport = () => {} } = {}) {
  const controller = new AbortController();
  let timer;
  let inFlight;
  let before;
  let after = null;

  function report(counts) {
    if (controller.signal.aborted) return;
    try { onReport(counts); } catch { /* Reporting errors do not stop recovery. */ }
  }

  async function tick() {
    before ??= new Date(Date.now() - INTERVAL_MS);
    try {
      const page = await runGatewayReconciliationPage({ before, after, signal: controller.signal });
      after = page.nextCursor;
      if (!after) before = undefined;
      if (Object.keys(page.counts).length > 0) report(page.counts);
    } catch {
      report({ scan_unavailable: 1 });
    }
  }

  function schedule() {
    timer = setTimeout(() => {
      inFlight = tick().finally(() => {
        inFlight = undefined;
        if (!controller.signal.aborted) schedule();
      });
    }, INTERVAL_MS);
    timer.unref();
  }

  schedule();
  return async () => {
    controller.abort();
    clearTimeout(timer);
    await inFlight;
  };
}
