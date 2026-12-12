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

// Dedicated collection contract; never wired to server startup here.
const MONGO_READ = { readPreference: 'primary', readConcern: { level: 'majority' } };
const MONGO_WRITE = { writeConcern: { w: 'majority' } };

export async function ensureChatRunStateIndexes(collection) {
  await collection.createIndexes([
    { key: { runId: 1 }, name: 'chat_run_id', unique: true },
    { key: { purgeAt: 1 }, name: 'chat_run_receipt_ttl', expireAfterSeconds: 0 },
  ]);
}

export function createMongoChatRunState(collection, { clock = Date.now } = {}) {
  const filterFor = (scope, runId) => ({
    scope: scopeKey(scope),
    runId: requireString(runId, ID, 'runId'),
  });
  const read = (filter) => collection.findOne(filter, MONGO_READ);

  async function create(scope, { idempotencyKey, requestDigest }, synthetic) {
    const owner = scopeKey(scope);
    requireString(idempotencyKey, ID, 'idempotencyKey');
    requireString(requestDigest, DIGEST, 'requestDigest');
    // Mongo's built-in unique _id index arbitrates identical concurrent creates.
    const _id = createHash('sha256').update(JSON.stringify([owner, idempotencyKey])).digest('hex');

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const now = clock();
      const run = {
        _id, scope: owner, runId: randomUUID(), digest: requestDigest, state: 'queued',
        revision: 0, createdAt: now, updatedAt: now, expiresAt: now + RUN_TTL_MS,
        purgeAt: new Date(now + RUN_TTL_MS + PURGE_GRACE_MS),
        ...(synthetic && { operation: SYNTHETIC_PROGRESS, checkpointStep: 0, leaseAttempts: 0 }),
      };
      try {
        await collection.insertOne(run, MONGO_WRITE);
        return { outcome: 'created', receipt: receipt(run, now) };
      } catch (error) {
        if (error?.code !== 11000) throw error;
        const prior = await read({ _id, scope: owner });
        // TTL cleanup may delete between failed insert and read; retry once.
        if (!prior) continue;
        const checkedAt = clock();
        if (checkedAt >= prior.purgeAt.getTime()) return { outcome: 'retention_pending' };
        if ((prior.operation === SYNTHETIC_PROGRESS) !== synthetic || prior.digest !== requestDigest) return { outcome: 'conflict' };
        return { outcome: 'replayed', receipt: receipt(prior, checkedAt) };
      }
    }
    return { outcome: 'retry' };
  }

  return {
    create: (scope, value) => create(scope, value, false),
    // Private fixture/dispatcher entry; no HTTP route calls it.
    seedSyntheticProgress: (scope, value) => create(scope, value, true),

    async get(scope, runId) {
      const run = await read(filterFor(scope, runId));
      const now = clock();
      return run && now < run.purgeAt.getTime() ? receipt(run, now) : null;
    },

    async transition(scope, runId, { command, expectedRevision }) {
      if (typeof command !== 'string' || !Object.hasOwn(TRANSITIONS, command)
        || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw new TypeError('Invalid command or revision');
      }
      const filter = filterFor(scope, runId);
      const [allowed, next] = TRANSITIONS[command];
      const current = await read(filter);
      const now = clock();
      const explain = (run, checkedAt) => {
        if (!run || checkedAt >= run.purgeAt.getTime()) return { outcome: 'not_found' };
        const safe = receipt(run, checkedAt);
        if (checkedAt >= run.expiresAt) return { outcome: 'expired', receipt: safe };
        if (run.revision !== expectedRevision) return { outcome: 'conflict', receipt: safe };
        if ((run.operation === SYNTHETIC_PROGRESS && command !== 'cancel') || !allowed.includes(run.state)) return { outcome: 'invalid_transition', receipt: safe };
        return null;
      };
      const rejection = explain(current, now);
      if (rejection) return rejection;
      const result = await collection.findOneAndUpdate(
        { ...filter, revision: expectedRevision, state: current.state, $expr: {
          // Check against database time at the actual commit, not merely read time.
          $gt: ['$expiresAt', { $toLong: '$$NOW' }],
        } },
        [{ $set: {
          state: next ?? (current.state === 'queued' ? 'cancelled' : 'cancel_requested'),
          updatedAt: { $toLong: '$$NOW' },
          revision: { $add: ['$revision', 1] },
        } }],
        { ...MONGO_WRITE, returnDocument: 'after' },
      );
      if (result) return { outcome: 'applied', receipt: receipt(result, result.updatedAt) };
      const observed = await read(filter);
      return explain(observed, clock()) ?? { outcome: 'retry' };
    },
  };
}

const SYNTHETIC_PROGRESS = 'synthetic_progress_v1';
const LEASE_MS = 10_000;
const MAX_LEASE_ATTEMPTS = 3;
const LAST_SYNTHETIC_STEP = 3;
const NOW_MS = { $toLong: '$$NOW' };
const BEFORE_EXPIRY = { $gt: ['$expiresAt', NOW_MS] };
const LEASE_INACTIVE = { $lte: [{ $ifNull: ['$leaseDeadline', 0] }, NOW_MS] };
const LEASE_ACTIVE = { $gt: ['$leaseDeadline', NOW_MS] };
const NEXT_DEADLINE = { $min: ['$expiresAt', { $add: [NOW_MS, LEASE_MS] }] };
const UPDATE_OPTIONS = { ...MONGO_WRITE, returnDocument: 'after' };

function syntheticUpdate(collection, filter, changes) {
  return collection.findOneAndUpdate(filter, [{ $set: {
    ...changes, revision: { $add: ['$revision', 1] }, updatedAt: NOW_MS,
  } }], UPDATE_OPTIONS);
}

function leaseScope(scope, runId) {
  return { scope: scopeKey(scope), runId: requireString(runId, ID, 'runId'), operation: SYNTHETIC_PROGRESS };
}

function revisionGuard(expectedRevision) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new TypeError('Invalid revision');
  return { revision: expectedRevision };
}

function leaseProgress(run) {
  return { ...receipt(run, run.updatedAt), step: run.checkpointStep, attempts: run.leaseAttempts };
}

function clearLease(changes) {
  return { ...changes, leaseToken: '$$REMOVE', leaseDeadline: '$$REMOVE' };
}

/**
 * A durable, internal-only exercise for a single inert progress operation.
 * A claim token is an opaque fence, not a credential for any public route.
 * No automatic dispatcher, scheduler, callback, input text or outbound call.
 */
export function createMongoSyntheticProgressLeases(collection) {
  function withFence(scope, runId, token, expectedRevision, match) {
    return {
      ...leaseScope(scope, runId), ...revisionGuard(expectedRevision),
      leaseToken: requireString(token, ID, 'leaseToken'), ...match,
      $expr: { $and: [BEFORE_EXPIRY, LEASE_ACTIVE] },
    };
  }
  const saved = (run) => run ? { outcome: 'applied', progress: leaseProgress(run) } : { outcome: 'unavailable' };

  return {
    async claim(scope, runId) {
      const target = leaseScope(scope, runId);
      const token = randomUUID();
      const claimed = await syntheticUpdate(collection, {
        ...target, leaseAttempts: { $lt: MAX_LEASE_ATTEMPTS },
        state: { $in: ['queued', 'running'] }, $expr: { $and: [BEFORE_EXPIRY, LEASE_INACTIVE] },
      }, {
        state: 'running', leaseToken: token, leaseDeadline: NEXT_DEADLINE,
        leaseAttempts: { $add: ['$leaseAttempts', 1] },
      });
      if (claimed) return { outcome: 'claimed', token, progress: leaseProgress(claimed) };
      const exhausted = await syntheticUpdate(collection, {
        ...target, state: 'running', leaseAttempts: { $gte: MAX_LEASE_ATTEMPTS },
        $expr: { $and: [BEFORE_EXPIRY, LEASE_INACTIVE] },
      }, clearLease({ state: 'failed' }));
      return exhausted ? { outcome: 'exhausted', progress: leaseProgress(exhausted) } : { outcome: 'unavailable' };
    },

    async checkpoint(scope, runId, { token, expectedRevision, step }) {
      if (!Number.isInteger(step) || step < 1 || step > LAST_SYNTHETIC_STEP) throw new TypeError('Invalid step');
      return saved(await syntheticUpdate(collection,
        withFence(scope, runId, token, expectedRevision, { state: 'running', checkpointStep: step - 1 }),
        { checkpointStep: step, leaseDeadline: NEXT_DEADLINE },
      ));
    },

    async complete(scope, runId, { token, expectedRevision }) {
      return saved(await syntheticUpdate(collection,
        withFence(scope, runId, token, expectedRevision, { state: 'running', checkpointStep: LAST_SYNTHETIC_STEP }),
        clearLease({ state: 'succeeded' }),
      ));
    },

    async acknowledgeCancel(scope, runId, { token, expectedRevision }) {
      return saved(await syntheticUpdate(collection,
        withFence(scope, runId, token, expectedRevision, { state: 'cancel_requested' }),
        clearLease({ state: 'cancelled' }),
      ));
    },

    // No executor can still perform even synthetic state changes once its lease
    // expires. A later scoped reconciliation can safely finalize cancellation.
    async settleCancelled(scope, runId, { expectedRevision }) {
      return saved(await syntheticUpdate(collection, {
        ...leaseScope(scope, runId), ...revisionGuard(expectedRevision), state: 'cancel_requested',
        $expr: { $and: [BEFORE_EXPIRY, LEASE_INACTIVE] },
      }, clearLease({ state: 'cancelled' })));
    },
  };
}
