const WINDOW = 15 * 60_000;
const MIN = 30;
const MAX = 100_000;
const known = new Set(['GMAIL', 'NOTION', 'GITHUB', 'GOOGLEDRIVE', 'GOOGLESHEETS', 'GOOGLEDOCS', 'GOOGLECALENDAR', 'SLACK', 'OUTLOOK']);

export function recognizedComposioToolkit(tool) {
  if (typeof tool !== 'string') return null;
  const prefix = tool.split('_', 1)[0];
  return known.has(prefix) ? prefix : null;
}

export function classifyComposioSchemaSignal(error) {
  if (error?.name === 'ComposioToolSchemaInvalidError') return 'validation';
  const code = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  if (code === 408 || code === 504 || error?.name === 'APIConnectionTimeoutError') return 'timeout';
  if (error?.name === 'ComposioToolNotFoundError' || Number.isInteger(code) && code >= 400 && code < 600) return 'observed';
  return null;
}

export function createComposioReliabilityShadow({ now = Date.now } = {}) {
  const bins = new Map();
  return {
    observe(toolkit, signal) {
      if (!known.has(toolkit) || !['validation', 'timeout', 'observed'].includes(signal)) return;
      const w = Math.floor(now() / WINDOW);
      for (const slot of bins.keys()) if (slot < w - 1 || slot > w) bins.delete(slot);
      if (!bins.has(w)) bins.set(w, new Map());
      const bin = bins.get(w);
      if (!bin.has(toolkit)) bin.set(toolkit, { count: 0, timeout: 0, validation: 0 });
      const item = bin.get(toolkit);
      if (item.count >= MAX) return;
      item.count++;
      if (signal !== 'observed') item[signal]++;
    },
    snapshot() {
      const observedAt = now(), w = Math.floor(observedAt / WINDOW);
      const current = bins.get(w), prior = bins.get(w - 1);
      let toolkitsWithTimeoutSpike = 0, toolkitsWithValidationSpike = 0, toolkitsObserved = 0, samples = Infinity;
      for (const toolkit of known) {
        const a = current?.get(toolkit), b = prior?.get(toolkit);
        if (!a || !b || Math.min(a.count, b.count) < MIN) continue;
        samples = Math.min(samples, a.count, b.count);
        toolkitsObserved++;
        if (a.timeout / a.count - b.timeout / b.count >= .05 - Number.EPSILON) toolkitsWithTimeoutSpike++;
        if (a.validation / a.count - b.validation / b.count >= .05 - Number.EPSILON) toolkitsWithValidationSpike++;
      }
      if (toolkitsObserved < 2) return null;
      return { id: 23, observedAt, samples, stats: { toolkitsWithTimeoutSpike, toolkitsWithValidationSpike, toolkitsObserved } };
    },
  };
}

export const composioReliabilityShadow = createComposioReliabilityShadow();
