const SHORT_START_MS = 16_000;
const NORMAL_START_MS = 38_000;

// Bound the silence before the first deliverable token/tool call, not the
// duration of an active stream. Scope the fast greeting budget narrowly.
export function flowStreamStartBudgetMs({ product, operation, input }) {
  if (product !== 'flow' || operation !== 'flow_chat') return null;
  const greeting = !input?.history?.length && !input?.images?.length && !input?.files?.length &&
    /^(?:hi|hello|hey|namaste|good morning|good afternoon|good evening)[!.\s]*$/i.test(input?.text?.trim() ?? '');
  return greeting ? SHORT_START_MS : NORMAL_START_MS;
}

export function setFlowStreamStartDeadline({ budgetMs, started, onTimeout }) {
  if (budgetMs === null) return () => {};
  const timer = setTimeout(() => {
    if (!started()) onTimeout();
  }, budgetMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}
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