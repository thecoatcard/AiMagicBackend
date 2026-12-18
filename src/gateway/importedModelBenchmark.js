import { validModelId } from '../services/geminiCatalog.js';

const RULE_VERSION = 'fixed-json-controls-v1';
const fixtureId = i => 'benchmark-' + String(i + 1).padStart(2, '0');
const CASES = Object.freeze(Array.from({ length: 30 }, (_, n) => {
  const i = n + 1;
  const a = (i * 7) % 53, b = (i * 3) % 29;
  if (n % 3 === 0) return { id: fixtureId(n), prompt: 'Return one JSON object with exactly key "value" containing the integer sum of ' + a + ' and ' + b + '.', expected: a + b };
  if (n % 3 === 1) return { id: fixtureId(n), prompt: 'Return one JSON object with exactly key "value" containing the larger integer of ' + a + ' and ' + b + '.', expected: Math.max(a, b) };
  return { id: fixtureId(n), prompt: 'Return one JSON object with exactly key "value" containing the number of code points in "' + 'a'.repeat(a % 5 + 1) + 'b".', expected: a % 5 + 2 };
}));
const expectedIds = new Set(CASES.map(row => row.id));
const MAX_MS = 60_000;

export function checkBenchmarkModels(routing, { product, operation, candidate }) {
  const route = routing?.routes?.find(row => row.product === product && row.operation === operation);
  if (!route || !['generate', 'stream'].includes(route.kind)) return null;
  const imported = routing.imported?.find(row => row.id === candidate && row.kinds?.includes(route.kind));
  const incumbent = route.selected_model ?? route.default_model;
  if (!imported || !validModelId(candidate) || !validModelId(incumbent) || incumbent === candidate) return null;
  return { product, operation, kind: route.kind, candidate, incumbent };
}

function validOutput(value, expected) {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try {
    const obj = JSON.parse(value);
    return obj !== null && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length === 1 &&
      Object.hasOwn(obj, 'value') && obj.value === expected;
  } catch { return false; }
}

async function probe(dispatch, model, fixture, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  const start = performance.now();
  let stop;
  try {
    const timeout = new Promise(resolve => {
      stop = () => resolve(null);
      signal.addEventListener('abort', stop, { once: true });
    });
    const result = await Promise.race([timeout, Promise.resolve().then(() => dispatch({
      model, input: { text: fixture.prompt, responseFormat: 'json' }, signal,
    }))]);
    if (signal.aborted) return null;
    return { fixture: fixture.id, passed: result?.status === 'SUCCEEDED' && result.finishReason !== 'MAX_TOKENS' &&
      validOutput(result.value, fixture.expected), latencyMs: Math.min(MAX_MS, Math.ceil(performance.now() - start)) };
  } catch {
    if (signal.aborted) return null;
    return { fixture: fixture.id, passed: false, latencyMs: Math.min(MAX_MS, Math.ceil(performance.now() - start)) };
  } finally { signal.removeEventListener('abort', stop); }
}

// An isolated harness supplies dispatch. This is never called by normal inference,
// model import, or the owner report endpoint; none of those can launch 60 calls.
export async function runSyntheticModelBenchmark(models, { dispatch, now = Date.now, timeoutMs = 2500 } = {}) {
  if (typeof dispatch !== 'function' || !validModelId(models?.candidate) || !validModelId(models?.incumbent) ||
      models.candidate === models.incumbent || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw new TypeError('Invalid benchmark');
  const result = { version: RULE_VERSION, models: { candidate: models.candidate, incumbent: models.incumbent }, candidate: [], incumbent: [] };
  for (const [i, fixture] of CASES.entries()) {
    for (const role of i % 2 ? ['incumbent', 'candidate'] : ['candidate', 'incumbent']) {
      const observation = await probe(dispatch, models[role], fixture, timeoutMs);
      if (!observation) return { ...result, observedAt: now(), stopped: 'probe_timeout' };
      result[role].push(observation);
    }
  }
  return { ...result, observedAt: now() };
}

function summarize(scores) {
  if (!Array.isArray(scores) || scores.length !== CASES.length) return null;
  const seen = new Set(), latency = [];
  for (const item of scores) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).some(k => !['fixture', 'passed', 'latencyMs'].includes(k)) ||
        !expectedIds.has(item.fixture) || seen.has(item.fixture) ||
        typeof item.passed !== 'boolean' || !Number.isSafeInteger(item.latencyMs) || item.latencyMs < 0 || item.latencyMs > MAX_MS) return null;
    seen.add(item.fixture);
    if (item.passed) latency.push(item.latencyMs);
  }
  latency.sort((a, b) => a - b);
  return { successRate: latency.length / CASES.length, p95ms: latency[Math.ceil(latency.length * .95) - 1] ?? null };
}

export function benchmarkToSnapshot(report, models) {
  if (!report || report.version !== RULE_VERSION || !Number.isSafeInteger(report.observedAt) ||
      Object.keys(report).some(k => !['version', 'models', 'observedAt', 'candidate', 'incumbent'].includes(k)) ||
      !report.models || Object.keys(report.models).length !== 2 || report.models.candidate !== models?.candidate ||
      report.models.incumbent !== models?.incumbent) return null;
  const candidate = summarize(report.candidate), incumbent = summarize(report.incumbent);
  if (!candidate || !incumbent) return null;
  return { id: 9, observedAt: report.observedAt, samples: CASES.length,
    stats: { syntheticSuccessRate: candidate.successRate, incumbentSuccessRate: incumbent.successRate,
      ...(candidate.p95ms !== null && { syntheticP95Ms: candidate.p95ms }),
      ...(incumbent.p95ms !== null && { incumbentP95Ms: incumbent.p95ms }) } };
}
