const MAX_CONCURRENCY_WAIT_MS = 10_000;
const CONCURRENCY_RETRY_MS = 750;

export function concurrencyWaitMs(maxProviderMs) {
  return Math.min(MAX_CONCURRENCY_WAIT_MS, maxProviderMs);
}

export function waitForConcurrency(signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const delay = CONCURRENCY_RETRY_MS + Math.floor(Math.random() * CONCURRENCY_RETRY_MS);
    const finish = available => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(available);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), delay);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
