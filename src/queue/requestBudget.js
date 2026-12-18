/** Bound request-side queue work without replaying an in-flight mutation. */
export async function withQueueRequestBudget(work, timeoutMs = 5_000) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const failure = Object.assign(new Error('Queue request timed out'), { code: 'QUEUE_REQUEST_TIMEOUT' });
          controller.abort(failure);
          reject(failure);
        }, timeoutMs);
      }),
      Promise.resolve().then(() => work(controller.signal)),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
