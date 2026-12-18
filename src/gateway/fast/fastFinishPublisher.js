const RETRY_BUFFER_MAX = 1000;
const RETRY_EVERY_MS = 5000;
const RETRY_FANOUT = 8;
const MAX_WAIT_MS = 2000;

export async function waitForFinishWork(tasks, maxWaitMs = MAX_WAIT_MS) {
  if (!tasks.length) return;
  let timer;
  try {
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise(resolve => { timer = setTimeout(resolve, maxWaitMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Retry only after a write promise rejects, without blocking unrelated receipts. A deadline only bounds the
 * local wait: a write still awaiting an acknowledgment is never issued again
 * while it is in flight. These in-memory retries are not a durable outbox.
 */
export function createFastFinishPublisher({ retryEveryMs = RETRY_EVERY_MS, maxWaitMs = MAX_WAIT_MS,
  retryFanout = RETRY_FANOUT, maxBuffer = RETRY_BUFFER_MAX,
  warn = () => console.warn('[gateway] finish retry buffer is full'),
} = {}) {
  const initial = new Set();
  const queue = [];
  let retryInFlight = 0;
  let retryTimer;
  let retryPass;
  let reportedFull = false;

  function schedule() {
    if (retryTimer || retryPass || queue.length === 0) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void retryBatch();
    }, retryEveryMs);
    retryTimer.unref?.();
  }

  function enqueue(entry) {
    if (queue.length + retryInFlight >= maxBuffer) {
      if (!reportedFull) {
        reportedFull = true;
        try { warn(); } catch { /* Logging does not affect the receipt. */ }
      }
      return;
    }
    reportedFull = false;
    queue.push(entry);
    schedule();
  }

  function attempt(entry) {
    return Promise.resolve().then(() => entry.write(entry.args));
  }

  function retryBatch() {
    if (retryPass) return retryPass;
    if (queue.length === 0) return Promise.resolve();
    clearTimeout(retryTimer);
    retryTimer = null;
    const batch = queue.splice(0, retryFanout);
    retryInFlight += batch.length;
    const writes = batch.map(entry => attempt(entry).then(() => {
      retryInFlight--;
    }, () => {
      retryInFlight--;
      enqueue(entry);
    }));
    retryPass = waitForFinishWork(writes, maxWaitMs).finally(() => {
      retryPass = null;
      schedule();
    });
    return retryPass;
  }

  function publish(write, args) {
    const entry = { write, args };
    const pending = attempt(entry).catch(() => enqueue(entry)).finally(() => initial.delete(pending));
    initial.add(pending);
  }

  async function flush() {
    await waitForFinishWork([...initial], maxWaitMs);
    // One bounded pass on shutdown; do not fan out an entire backlog.
    await retryBatch();
  }

  return { publish, flush };
}
