// Shape and size check for a flow_control proposal (contract section 2). The backend never judges
// scope or safety: the client validates the target and runs the action. Anything off-shape is rejected.

const KINDS = new Set(['click', 'type', 'key', 'scroll', 'navigate', 'fill', 'wait', 'done', 'ask_user']);
const RISKS = new Set(['read', 'write', 'sensitive']);
const ACTION_KEYS = new Set(['kind', 'targetRef', 'text', 'keys', 'url', 'dx', 'dy']);
const TOP_KEYS = new Set(['action', 'risk', 'reason']);
const STRING_LIMITS = { targetRef: 256, text: 8 * 1024, keys: 128, url: 2048 };
const MAX_REASON_BYTES = 1024;
const MAX_DELTA = 100_000;

const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Returns the validated proposal (a fresh object) or null. */
export function parseControlProposal(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { return null; }
  }
  if (!isPlain(value) || !Object.keys(value).every(key => TOP_KEYS.has(key))) return null;
  const { action, risk, reason } = value;
  if (!RISKS.has(risk) || typeof reason !== 'string' || Buffer.byteLength(reason, 'utf8') > MAX_REASON_BYTES) return null;
  if (!isPlain(action) || !Object.keys(action).every(key => ACTION_KEYS.has(key)) || !KINDS.has(action.kind)) return null;
  const parsedAction = { kind: action.kind };
  for (const [field, max] of Object.entries(STRING_LIMITS)) {
    if (!Object.hasOwn(action, field)) continue;
    if (typeof action[field] !== 'string' || Buffer.byteLength(action[field], 'utf8') > max) return null;
    parsedAction[field] = action[field];
  }
  for (const field of ['dx', 'dy']) {
    if (!Object.hasOwn(action, field)) continue;
    if (typeof action[field] !== 'number' || !Number.isFinite(action[field]) || Math.abs(action[field]) > MAX_DELTA) return null;
    parsedAction[field] = action[field];
  }
  return { action: parsedAction, risk, reason };
}
