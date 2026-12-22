// A single upstream call may run for up to two minutes. Give bursts enough time
// for one of the active requests to finish, while staying within the gateway's
// three-minute request window.
const MAX_CONCURRENCY_WAIT_MS = 30_000;
const FLOW_CHAT_WAIT_MS = 2_500;
const CONCURRENCY_RETRY_MS = 750;

// Interactive desktop chat has a much shorter first-byte deadline than
// background operations. Don't keep polling Redis/Mongo for 30 seconds
// after its caller has stopped waiting. This does not change any quota.
export function concurrencyWaitMs(maxProviderMs, request) {
  const interactive = request?.product === 'flow' && request?.operation === 'flow_chat';
  return Math.min(interactive ? FLOW_CHAT_WAIT_MS : MAX_CONCURRENCY_WAIT_MS, maxProviderMs);
}

export function waitForConcurrency(signal, remainingMs = Infinity) {
  if (signal?.aborted || remainingMs <= 0) return Promise.resolve(false);
  return new Promise(resolve => {
    const jitter = CONCURRENCY_RETRY_MS + Math.floor(Math.random() * CONCURRENCY_RETRY_MS);
    const delay = Math.min(jitter, remainingMs);
    const finish = available => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(available);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(delay < remainingMs), delay);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
