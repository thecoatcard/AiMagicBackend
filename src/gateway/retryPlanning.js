const MAX_PLANNING_MS = 1000;

/** Don't let optional retry planning postpone recording a known provider failure. */
export async function planGatewayRetry(retry, details, { deadlineAtMs, signal }) {
  const budget = Math.floor(Math.min(MAX_PLANNING_MS, deadlineAtMs - performance.now()));
  if (!Number.isFinite(budget) || budget < 1 || signal?.aborted) return null;
  const controller = new AbortController();
  let timer, interrupt;
  const stopped = new Promise(resolve => { interrupt = resolve; });
  function stop() {
    controller.abort();
    interrupt(null);
  }
  signal?.addEventListener('abort', stop, { once: true });
  timer = setTimeout(stop, budget);
  try {
    const planned = Promise.resolve().then(() =>
      controller.signal.aborted ? null : retry({ ...details, retrySignal: controller.signal })).catch(() => null);
    const next = await Promise.race([stopped, planned]);
    return !controller.signal.aborted && typeof next?.dispatch === 'function' ? next : null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}
