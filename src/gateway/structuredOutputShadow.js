import { SHADOW_MIN_SAMPLE } from './routingShadowStats.js';
import { evaluateOpsShadow } from './opsShadowPlaybook.js';

export const STRUCTURED_SHADOW_BYTES = 64 * 1024;

export function inspectStructuredReply(text, { objectOnly = false } = {}) {
  if (typeof text !== 'string' || text.length === 0 ||
      text.length > STRUCTURED_SHADOW_BYTES || Buffer.byteLength(text, 'utf8') > STRUCTURED_SHADOW_BYTES) return 'unverified';
  try {
    const parsed = JSON.parse(text);
    if (objectOnly && (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) return 'invalid';
    return 'valid';
  } catch {
    return 'invalid';
  }
}

export function createStructuredStreamObserver({ objectOnly = false } = {}) {
  let bytes = 0, text = '';
  return {
    append(part) {
      if (text === null) return;
      bytes += Buffer.byteLength(part, 'utf8');
      if (bytes > STRUCTURED_SHADOW_BYTES) text = null;
      else text += part;
    },
    finish(reason) {
      const result = reason === 'STOP' ? inspectStructuredReply(text, { objectOnly }) : 'unverified';
      text = null;
      return result;
    },
  };
}

export function compareStructuredCohort(rows, actualModel, now = Date.now) {
  const measured = row => row.structuredValid + row.structuredInvalid;
  const rate = row => row.structuredInvalid / measured(row);
  const target = rows.find(row => row.model === actualModel);
  const alternatives = rows.filter(row => row.model !== actualModel && measured(row) >= SHADOW_MIN_SAMPLE)
    .sort((a, b) => (rate(a) - rate(b)) || (measured(b) - measured(a)));
  if (!target || measured(target) < SHADOW_MIN_SAMPLE || alternatives.length === 0) return { id: 6, status: 'insufficient_evidence' };
  const [best] = alternatives;
  const { status, baseline, options } = evaluateOpsShadow({
    id: 6, samples: Math.min(measured(target), measured(best)), observedAt: now(),
    stats: { invalidRate: rate(target), alternativeInvalidRate: rate(best) },
  }, { now });
  return { id: 6, status, baseline, options,
    actual: { model: target.model, verified: measured(target), invalid: target.structuredInvalid, unverified: target.structuredUnverified },
    alternative: { model: best.model, verified: measured(best), invalid: best.structuredInvalid, unverified: best.structuredUnverified } };
}
