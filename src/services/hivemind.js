import Redis from 'ioredis';
import { createHash, randomUUID } from 'crypto';
import { config } from '../config.js';
import { observeRetrievalEfficiency, retrievalEfficiencyShadow } from '../gateway/retrievalEfficiencyShadow.js';

// ── Dedicated Redis client for hivemind ──────────────────────────────────────
let _redis = null;
let closing = false;
let lastConnectionAttempt = null;
const RECONNECT_COOLDOWN_MS = 5_000;
const MAX_CONTEXTS = 96;
const MAX_VECTOR_SIZE = 4_096;
const MAX_PAYLOAD_BYTES = 128 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WRITE_CONTEXT = `
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
  redis.call('ZADD', KEYS[2], ARGV[3], KEYS[1])
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', tonumber(ARGV[3]) - tonumber(ARGV[2]) * 1000)
  redis.call('ZREMRANGEBYRANK', KEYS[2], 0, -tonumber(ARGV[4]) - 1)
  redis.call('EXPIRE', KEYS[2], ARGV[2])
  return 1
`;

function getHivemindRedis() {
  if (closing || !config.hivemindRedisUrl) return null;
  if (_redis?.status === 'end') _redis = null;
  if (!_redis) {
    const now = Date.now();
    const elapsed = lastConnectionAttempt === null ? Infinity : now - lastConnectionAttempt;
    if (elapsed >= 0 && elapsed < RECONNECT_COOLDOWN_MS) return null;
    lastConnectionAttempt = now;
    _redis = new Redis(config.hivemindRedisUrl, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      lazyConnect: true,
      retryStrategy: (times) => (times > 3 ? null : Math.min(times * 200, 2000)),
    });
    _redis.on('error', (err) => console.error('[Hivemind Redis]', err.message));
    _redis.connect().catch(() => {});
  }
  return _redis;
}

/**
 * Check if hivemind is available (Redis URL configured and client connected).
 */
export function isHivemindEnabled() {
  return Boolean(config.hivemindRedisUrl);
}

// ── Cosine similarity ────────────────────────────────────────────────────────
function cosineSimilarity(a, b) {
  let dot = 0, magA = 0, magB = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot  += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

// ── Key helpers ──────────────────────────────────────────────────────────────
function accountPrefix(email) {
  if (typeof email !== 'string' || email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) return null;
  const scope = createHash('sha256').update(email.toLowerCase()).digest('hex');
  return `hm:v2:{${scope}}:`;
}

/**
 * Store a prompt+response pair as an embedding vector in the dedicated Redis.
 * Each entry auto-expires after hivemindTtlSecs (default 4 hours).
 *
 * @param {string}   userEmail - User's email
 * @param {string}   text      - Concatenated prompt + response snippet
 * @param {number[]} vector    - Embedding vector from Gemini
 */
export async function storeContext(userEmail, text, vector) {
  const prefix = accountPrefix(userEmail);
  if (!prefix || typeof text !== 'string' || !Array.isArray(vector) || !vector.length || vector.length > MAX_VECTOR_SIZE) return false;
  const values = Array.from(vector);
  if (!values.every(Number.isFinite)) return false;
  const redis = getHivemindRedis();
  if (!redis) return false;

  try {
    const key = prefix + 'entry:' + randomUUID();
    const maxSnippet = Math.min(2_000, Math.max(1, config.hivemindMaxSnippetLen ?? 500));
    const snippet = text.length > maxSnippet ? text.slice(0, maxSnippet) + '\u2026' : text;
    const time = Date.now();
    const payload = JSON.stringify({ t: snippet, v: values, ts: time });
    if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) return false;
    return await redis.eval(WRITE_CONTEXT, 2, key, prefix + 'index',
      payload, config.hivemindTtlSecs, time, MAX_CONTEXTS) === 1;
  } catch (err) {
    // Fire-and-forget — hivemind is non-critical
    console.warn('[Hivemind] storeContext write unconfirmed');
    return false;
  }
}

/**
 * Retrieve the top-K most relevant context snippets for a user given a query vector.
 *
 * @param {string}   userEmail   - User's email
 * @param {number[]} queryVector - Embedding of the current prompt
 * @returns {Promise<string[]>}  - Array of relevant text snippets, most relevant first
 */
export async function retrieveContext(userEmail, queryVector, {
  signal,
  retrievalShadow = config.gatewayDecisionShadowEnabled ? retrievalEfficiencyShadow : null,
} = {}) {
  const prefix = accountPrefix(userEmail);
  if (signal?.aborted || !prefix || !Array.isArray(queryVector) || !queryVector.length ||
      queryVector.length > MAX_VECTOR_SIZE || !Array.from(queryVector).every(Number.isFinite)) return [];
  const redis = getHivemindRedis();
  if (!redis) return [];

  try {
    const entryPrefix = prefix + 'entry:';
    const indexed = await redis.zrevrange(prefix + 'index', 0, MAX_CONTEXTS - 1);
    if (signal?.aborted) return [];
    const keys = indexed.filter(key => typeof key === 'string' &&
      key.startsWith(entryPrefix) && UUID.test(key.slice(entryPrefix.length)));
    const entries = [];
    let corrupt = keys.length !== indexed.length;
    if (keys.length) {
      const values = await redis.mget(...keys);
      if (signal?.aborted) return [];
      for (const val of values) {
        if (!val) continue;
        try {
          if (Buffer.byteLength(val) > MAX_PAYLOAD_BYTES) { corrupt = true; continue; }
          const entry = JSON.parse(val);
          if (Array.isArray(entry?.v) && entry.v.length === queryVector.length &&
              entry.v.every(Number.isFinite) && typeof entry.t === 'string' && entry.t.length > 0 && entry.t.length <= 2_001) {
            entries.push(entry);
          } else corrupt = true;
        } catch { corrupt = true; }
      }
    }
    if (entries.length === 0) {
      if (retrievalShadow && !corrupt) observeRetrievalEfficiency(true, 'retrieval_miss', retrievalShadow);
      return [];
    }

    // Score each entry by cosine similarity
    const scored = entries.map(e => ({
      text: e.t,
      score: cosineSimilarity(queryVector, e.v),
    }));

    // Order: filter (drop low-relevance) → sort desc → slice top-K.
    // Filtering before sort/slice prevents weak matches from squeezing out
    // strong-but-late entries when the user has more than topK snippets.
    // Fallback to 0.3 if config doesn't define the threshold (e.g. test mocks).
    const threshold = config.hivemindSimThreshold ?? 0.3;
    const filtered = scored.filter(s => s.score > threshold);
    filtered.sort((a, b) => b.score - a.score);
    const topK = Number.isSafeInteger(config.hivemindTopK) ? Math.max(0, Math.min(config.hivemindTopK, 16)) : 3;
    const snippets = filtered.slice(0, topK).map(s => s.text);
    if (retrievalShadow && (snippets.length || !corrupt)) {
      observeRetrievalEfficiency(true, snippets.length ? 'retrieval_hit' : 'retrieval_miss', retrievalShadow);
    }
    return snippets;
  } catch (err) {
    console.warn('[Hivemind] retrieveContext error:', err.message);
    return [];
  }
}

/**
 * Build a system instruction prefix from retrieved context snippets.
 * This gets prepended to the user's systemInstruction (if any).
 *
 * @param {string[]} snippets - Retrieved context snippets
 * @returns {string|null}     - System instruction prefix, or null if empty
 */
export function buildContextPrefix(snippets) {
  if (!snippets || snippets.length === 0) return null;

  const lines = snippets.map((s, i) => `[${i + 1}] ${s}`).join('\n');
  return `Relevant prior context from this user's recent session:\n${lines}\n\nUse the above context to maintain continuity. If the user references something from a prior exchange, use the context above to provide a coherent response.`;
}

/**
 * Graceful shutdown — disconnect hivemind Redis.
 */
export async function shutdownHivemind() {
  closing = true;
  const client = _redis;
  _redis = null;
  if (client && client.status !== 'end') await client.quit().catch(() => client.disconnect());
}
