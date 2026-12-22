// Preparation is read-only and does not claim a provider slot. An unresponsive
// preparation must not strand the HTTP request or start execution later.
export async function abortablePreparation(work, signal) {
  if (signal.aborted) return null;
  let stop;
  const interrupted = new Promise(resolve => { stop = () => resolve(null); });
  signal.addEventListener('abort', stop, { once: true });
  try { return await Promise.race([Promise.resolve().then(work), interrupted]); }
  finally { signal.removeEventListener('abort', stop); }
}