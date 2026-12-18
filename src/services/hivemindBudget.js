/** One budget for optional context, including supporting I/O that cannot itself be aborted. */
export async function withHivemindBudget(parent, work, timeoutMs = 1_500) {
  if (parent?.aborted) return { status: 'cancelled' };
  const controller = new AbortController();
  let timer;
  let stop;
  const abort = () => stop('cancelled');
  try {
    const interrupted = new Promise(resolve => {
      stop = status => {
        controller.abort();
        resolve({ status });
      };
      parent?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => stop('timeout'), timeoutMs);
    });
    if (parent?.aborted) abort();
    const pending = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return work(controller.signal);
    }).then(value => ({ status: 'completed', value }), () => ({ status: 'unavailable' }));
    return await Promise.race([interrupted, pending]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
  }
}
