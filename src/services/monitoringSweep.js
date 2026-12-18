/**
 * Independent probe slots. When a dependency ignores cancellation, its slot
 * stays occupied until it settles; other probes still run each tick.
 */
export function createMonitoringSweep(probes, { timeoutMs = 5000, onStatus = () => {} } = {}) {
  const running = new Map();
  let stopped = false;

  async function runProbe(name, read) {
    if (stopped) return 'stopped';
    if (running.has(name)) return 'pending';

    const controller = new AbortController();
    running.set(name, controller);
    const work = Promise.resolve()
      .then(() => controller.signal.aborted ? 'stopped' : read(controller.signal))
      .then(status => status ?? 'ok', () => 'failed')
      .finally(() => running.delete(name));

    let timer;
    let onStop;
    const deadline = new Promise(resolve => {
      onStop = () => resolve(stopped ? 'stopped' : 'timeout');
      controller.signal.addEventListener('abort', onStop, { once: true });
      timer = setTimeout(() => controller.abort(), timeoutMs);
    });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onStop);
    }
  }

  return {
    async run() {
      const results = await Promise.all(Object.entries(probes).map(async ([name, read]) => {
        const status = await runProbe(name, read);
        try { onStatus(name, status); } catch { /* Reporting cannot block other probes. */ }
        return [name, status];
      }));
      return Object.fromEntries(results);
    },
    stop() {
      stopped = true;
      for (const controller of running.values()) controller.abort();
    },
  };
}
