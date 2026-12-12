import { createHash, randomUUID } from 'node:crypto';

export const RUN_TTL_MS = 24 * 60 * 60 * 1_000;
const PURGE_GRACE_MS = RUN_TTL_MS;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ACTIVE = new Set(['queued', 'running', 'cancel_requested']);
const TRANSITIONS = Object.freeze({
  start: [['queued'], 'running'],
  cancel: [['queued', 'running'], null],
  acknowledge_cancel: [['cancel_requested'], 'cancelled'],
  succeed: [['running'], 'succeeded'],
  fail: [['running'], 'failed'],
});

function requireString(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new TypeError(`Invalid ${label}`);
  return value;
}

function scopeKey(scope) {
  return JSON.stringify([
    requireString(scope?.userId, ID, 'userId'),
    requireString(scope?.workspaceId, ID, 'workspaceId'),
  ]);
}

function receipt(run, now) {
  return {
    runId: run.runId,
    state: now >= run.expiresAt && ACTIVE.has(run.state) ? 'expired' : run.state,
    revision: run.revision,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    expiresAt: run.expiresAt,
  };
}

/**
 * Reference contract for tests. Process-local only; not wired to an API.
 * All operations take authenticated ownership from the (future) server boundary.
 * Revisions are compare-and-set guards, not worker leases.
 */
export function createInMemoryChatRunState({ clock = Date.now } = {}) {
  const runs = new Map();
  const requests = new Map();

  function visibleRun(scope, runId, now) {
    const run = runs.get(requireString(runId, ID, 'runId'));
    return run?.scope === scopeKey(scope) && now < run.purgeAt ? run : null;
  }

  return {
    create(scope, { idempotencyKey, requestDigest }) {
      const owner = scopeKey(scope);
      requireString(idempotencyKey, ID, 'idempotencyKey');
      requireString(requestDigest, DIGEST, 'requestDigest');
      const now = clock();
      const key = createHash('sha256').update(JSON.stringify([owner, idempotencyKey])).digest('hex');
      const prior = runs.get(requests.get(key));
      if (prior && now < prior.purgeAt) {
        if (prior.digest !== requestDigest) return { outcome: 'conflict' };
        return { outcome: 'replayed', receipt: receipt(prior, now) };
      }
      if (prior) runs.delete(prior.runId);
      const run = {
        runId: randomUUID(), scope: owner, key, digest: requestDigest, state: 'queued',
        revision: 0, createdAt: now, updatedAt: now,
        expiresAt: now + RUN_TTL_MS, purgeAt: now + RUN_TTL_MS + PURGE_GRACE_MS,
      };
      runs.set(run.runId, run);
      requests.set(key, run.runId);
      return { outcome: 'created', receipt: receipt(run, now) };
    },

    get(scope, runId) {
      const now = clock();
      const run = visibleRun(scope, runId, now);
      return run ? receipt(run, now) : null;
    },

    transition(scope, runId, { command, expectedRevision }) {
      if (!Object.hasOwn(TRANSITIONS, command) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw new TypeError('Invalid command or revision');
      }
      const now = clock();
      const run = visibleRun(scope, runId, now);
      if (!run) return { outcome: 'not_found' };
      const rejected = (outcome) => ({ outcome, receipt: receipt(run, now) });
      if (now >= run.expiresAt) return rejected('expired');
      if (run.revision !== expectedRevision) return rejected('conflict');
      const [allowed, next] = TRANSITIONS[command];
      if (!allowed.includes(run.state)) return rejected('invalid_transition');
      run.state = next ?? (run.state === 'queued' ? 'cancelled' : 'cancel_requested');
      run.updatedAt = now;
      run.revision += 1;
      return { outcome: 'applied', receipt: receipt(run, now) };
    },

    purgeExpired() {
      const now = clock();
      let removed = 0;
      for (const [runId, run] of runs) {
        if (now < run.purgeAt) continue;
        runs.delete(runId);
        requests.delete(run.key);
        removed += 1;
      }
      return removed;
    },
  };
}
