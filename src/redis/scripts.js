import { createHash } from 'node:crypto';

const shaCache = new Map();

function shaOf(script) {
  let sha = shaCache.get(script);
  if (!sha) {
    sha = createHash('sha1').update(script).digest('hex');
    shaCache.set(script, sha);
  }
  return sha;
}

/**
 * Runs a Lua script by SHA so the script body is not sent on every call. If the
 * server has not cached the script yet (NOSCRIPT), sends the full script once;
 * EVAL also loads it into the script cache for later calls.
 * Do not use inside MULTI: a NOSCRIPT there fails the whole transaction.
 */
export async function runScript(redis, script, numKeys, ...args) {
  if (typeof redis.evalsha !== 'function') return redis.eval(script, numKeys, ...args);
  try {
    return await redis.evalsha(shaOf(script), numKeys, ...args);
  } catch (err) {
    if (typeof err?.message === 'string' && err.message.startsWith('NOSCRIPT')) {
      return redis.eval(script, numKeys, ...args);
    }
    throw err;
  }
}
