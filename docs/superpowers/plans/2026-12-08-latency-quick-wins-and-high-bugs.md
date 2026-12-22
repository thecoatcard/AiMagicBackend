# Latency Quick Wins and High-Severity Bug Fixes Implementation Plan

## Deployment review · 14 December 2026

The deployed server includes fast-path Developer API dispatch and configurable shared quotas. Validate recovery with the deployed pool mode and current Redis tests before applying any of the original patches.

See the [deployed API reference](../../../docs.md) and [remaining checks](../../../docs/REMAINING_WORK.md) for Render revision `4639a0e`.

## Historical record

The following findings, estimates and task states apply to the original review.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the four high-severity bugs (A1, A2, A6, A7) and land the low-risk latency wins from Phase 2 of the optimization plan, without touching the auth and rate-limiter work that is uncommitted in the main checkout.

**Architecture:** Each task is a small change to one module with its own tests. The fast path keeps its "no MongoDB on the request path" rule. Persistence becomes batched, quota recovery learns about fast path reservations, and the legacy key pool stops removing keys while they are in use.

**Tech Stack:** Node 22 (ESM), Fastify 5, ioredis 5, MongoDB driver 7, BullMQ 5, prom-client, Vitest 4.

**Spec:** `docs/OPTIMIZATION_AND_DEVELOPER_API_PLAN.md` (sections A1, A2, A6, A7, B6 and C Phase 2).

## Global Constraints

- Work on branch `perf/quick-wins-high-bugs` in a git worktree cut from `main` HEAD (`09defd0` or later). The main checkout has uncommitted changes in `src/auth/middleware.js`, `src/auth/otp.js`, `src/auth/roles.js`, `src/auth/session.js`, `src/middleware/rateLimiter.js`, `src/routes/auth.js` and three test files. **No task may modify those files.**
- Keep the existing code style: ESM, 2-space indent, single quotes, comments that explain why.
- The fast path request path (`executeFastRequest`, `fastAdmit`, `fastFinish`) must not gain any MongoDB call.
- Every task ends with `npx vitest run` green (Redis fixture tests stay skipped unless `GATEWAY_TEST_REDIS_URL` is set).
- Commit messages follow the repo style (`fix: ...`, `perf: ...`) and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A batch of persist jobs where one job is malformed or conflicts: the others must still be persisted and acked, and only the bad one may go to the dead stream (Task 1, test `falls back to one job at a time when the batch write fails`).
2. A usage event that already exists (worker restarted after writing but before acking): must count as persisted, not as a failure (Task 1, test `treats an existing identical usage event as already written`).
3. Redis restarted empty while fast path traffic is flowing: requests must get 429 `quota_reason: recovering` or be admitted after recovery, never admitted against zero counters (Task 3, test `recovers once and retries when the ready key is missing`).
4. A fast path request that ended `UNRESOLVED`: its concurrency lease must stay counted after recovery, like the database path (Task 4, test `keeps the lease of an unresolved fast request`).
5. A legacy key cooled down while another request is still using it: it must leave rotation and not come back when that request ends (Task 6, test `a key cooled during use is not put back`).

---

### Task 1: Batched persist worker (A1, part 1)

**Files:**
- Modify: `src/db/gatewayUsageEvents.js` (export an event builder)
- Modify: `src/gateway/fast/persistWorker.js`
- Test: `tests/gateway/fast/persistWorker.test.js`, `tests/db/gatewayUsageEvents.test.js`

**Interfaces:**
- Produces: `buildGatewayUsageEvent(input) -> object` in `gatewayUsageEvents.js`: returns exactly what `appendGatewayUsageEvent` inserts today (the internal `toFinalEvent(input)` result, `_id` included).
- Produces: `persistJobs(jobs: object[], { db?, log? } = {}) -> Promise<void>` in `persistWorker.js`. `persistJob(job, opts)` stays exported and becomes `persistJobs([job], opts)`.
- Produces: `processEntries(redis, entries: [id, fields][], { persistMany = persistJobs, persistOne = persistJob, log = console } = {}) -> Promise<void>`, exported for tests and used by the worker loop.
- Constant: `BATCH = 100` (was 20).

- [ ] **Step 1: Write the failing tests** in `tests/gateway/fast/persistWorker.test.js` (extend `fakeDb()` with `bulkWrite`, `insertMany` and `find(...).toArray()` mocks):
  - `persistJobs writes each collection once for a batch`: two jobs with one attempt each make exactly one `bulkWrite` on `gateway_requests` (2 ops), one `bulkWrite` on `gateway_provider_attempts` (2 ops) and one `insertMany` on `gateway_usage_events` (2 docs, `{ ordered: false, writeConcern: { w: 'majority' } }`). The upsert filters and updates equal what `persistJob` wrote before (`{ request_id }`, `{ request_id, attempt_number }`, same `$setOnInsert`/`$set`).
  - `treats an existing identical usage event as already written`: `insertMany` rejects with `{ code: 11000, writeErrors: [{ code: 11000, index: 0 }] }`, `find` returns the identical event → resolves.
  - `logs a conflicting usage event without failing the batch`: same, but `find` returns a different document → resolves and `log.warn` called with `'[gateway] persist usage event conflict'`.
  - `rethrows a usage event write error that is not a duplicate`: write error code `121` → rejects.
  - `processEntries acks every entry in one transaction when the batch succeeds`: 3 entries, `persistMany` resolves → one `redis.multi()` with `xack` and `xdel` called with all 3 ids; `persistOne` not called.
  - `falls back to one job at a time when the batch write fails`: `persistMany` rejects → `persistOne` called once per entry; ids whose `persistOne` resolves are acked; a failing one is left pending (existing retry/dead-stream behavior in `handle`).
  - `sends an unreadable entry straight to the dead stream`: one entry with `job` = `'not json'` → `xadd(PERSIST_DEAD_STREAM, ...)` and the remaining valid entries still go through `persistMany`.
  - In `tests/db/gatewayUsageEvents.test.js`: `buildGatewayUsageEvent matches the document appendGatewayUsageEvent inserts`.

- [ ] **Step 2: Run to verify they fail**
  Run: `npx vitest run tests/gateway/fast/persistWorker.test.js tests/db/gatewayUsageEvents.test.js`
  Expected: FAIL (`persistJobs`, `processEntries`, `buildGatewayUsageEvent` not exported).

- [ ] **Step 3: Implement.** `buildGatewayUsageEvent` wraps `toFinalEvent`. `persistJobs` builds the three operation lists and runs them with `Promise.all`. On a `11000`-only bulk error, fetch the duplicate `_id`s with one `find({ _id: { $in } }, { readConcern: { level: 'majority' }, readPreference: 'primary' })` and compare with `isDeepStrictEqual`; missing → throw (not majority committed), different → warn. `processEntries` parses all entries, sends unparseable ones to the existing `handle` path, persists the rest with `persistMany`, acks them in one `multi().xack(...ids).xdel(...ids).exec()`, and on failure calls the existing per-entry `handle` for each. `readBatch` and `reclaim` call `processEntries`.

- [ ] **Step 4: Run to verify they pass**
  Run: `npx vitest run tests/gateway/fast tests/db/gatewayUsageEvents.test.js`
  Expected: PASS

- [ ] **Step 5: Commit** `perf: persist fast path jobs in batches of 100`

---

### Task 2: Never trim persist jobs that are not written yet (A1, part 2)

**Files:**
- Modify: `src/gateway/fast/fastStore.js:12,89`
- Modify: `src/gateway/fast/persistWorker.js` (alert threshold)
- Modify: `src/metrics/index.js`, `src/index.js` (5-minute monitor)
- Test: new `tests/gateway/fast/fastStore.test.js`, `tests/gateway/fast/persistWorker.test.js`

**Interfaces:**
- Consumes: `getPersistBacklog() -> { length, pending }` (exists).
- Produces: `PERSIST_BACKLOG_ALERT = 10_000` and `isPersistBacklogHigh(backlog) -> boolean` in `persistWorker.js` (true when `length > PERSIST_BACKLOG_ALERT`, false when `length` is null).
- Produces: `gatewayPersistBacklogGauge`, a prom-client `Gauge` named `gateway_persist_backlog` with label `kind` (`length` | `pending`), in `src/metrics/index.js`.

- [ ] **Step 1: Write the failing tests**
  - `fastFinish adds the persist job without a MAXLEN cap`: mock `getRedis().multi()`; assert `xadd` called with `(PERSIST_STREAM, '*', 'job', <json>)`; no `'MAXLEN'` argument.
  - `isPersistBacklogHigh` returns `false` for `{ length: 10_000 }`, `true` for `{ length: 10_001 }`, `false` for `{ length: null }`.

- [ ] **Step 2: Run to verify they fail**
  Run: `npx vitest run tests/gateway/fast`
  Expected: FAIL

- [ ] **Step 3: Implement.** Drop `STREAM_MAXLEN` and the `MAXLEN ~` arguments (the worker already `XDEL`s acked entries, so stream length equals the backlog). In the existing 5-minute monitor in `src/index.js`, read `getPersistBacklog()`, set both gauge labels, and `server.log.error({ backlog }, '[gateway] persist backlog is high')` when `isPersistBacklogHigh` is true.

- [ ] **Step 4: Run to verify they pass**
  Run: `npx vitest run`
  Expected: PASS

- [ ] **Step 5: Commit** `fix: never trim fast path persist jobs before they are written`

---

### Task 3: Fast path admit refuses an unrecovered Redis (A2, part 1)

**Files:**
- Modify: `src/redis/gatewayReservation.js`
- Modify: `src/gateway/fast/fastStore.js` (`ADMIT_LUA`, `fastAdmit`)
- Test: `tests/gateway/fast/fastStore.test.js` (created in Task 2), `tests/redis/gatewayReservation.test.js`, new gated `tests/gateway/fast/fastStore.redis.test.js`

**Interfaces:**
- Produces: `ensureGatewayQuotaReady({ force = false } = {}) -> Promise<void>` in `gatewayReservation.js`. With recovery off: returns at once. When the current Redis client differs from the last verified one: runs `recoverOnce(redis, true)`. When `force` is true: if `READY_KEY` is missing, runs `recoverOnce(redis, false)`. Otherwise makes no Redis call.
- Produces: `isGatewayQuotaRecoveryEnabled() -> boolean` in `gatewayReservation.js`.
- `ADMIT_LUA` gets `KEYS[6]` = ready key and `ARGV[15]` = `'1'` when recovery is on, `'0'` otherwise. Order inside the script: idempotency replay check first, then `if ARGV[15] == '1' and redis.call('EXISTS', KEYS[6]) == 0 then return {0, 'recovering'} end`, then the reserve.
- `fastAdmit` result for a still-unrecovered Redis: `{ status: 'denied', reason: 'recovering' }` (the route already maps `recovering` to 429 with `quota_reason`).

- [ ] **Step 1: Write the failing tests**
  - `fastAdmit passes the ready key and the recovery flag`: with recovery enabled, `eval` is called with 6 keys, the 6th is `'gateway:ready:v2'`, and `ARGV[15]` is `'1'`.
  - `recovers once and retries when the ready key is missing`: `eval` resolves `[0, 'recovering']` then `[1, 'reserved']`; `ensureGatewayQuotaReady` called with `{ force: true }`; result `status: 'created'`.
  - `answers recovering when Redis is still not ready after one recovery`: two `[0, 'recovering']` → `{ status: 'denied', reason: 'recovering' }`; `eval` called exactly twice.
  - `ensureGatewayQuotaReady makes no Redis call when recovery is off or nothing changed`.
  - Gated (`describe.skipIf(!process.env.GATEWAY_TEST_REDIS_URL)`): against real Redis with no ready key and the flag `'1'`, `ADMIT_LUA` returns `[0, 'recovering']` and writes no quota key; a replayed idempotency key still returns the stored record.

- [ ] **Step 2: Run to verify they fail**
  Run: `npx vitest run tests/gateway/fast tests/redis/gatewayReservation.test.js`
  Expected: FAIL

- [ ] **Step 3: Implement** the guard, the two exports and the retry-once in `fastAdmit` (call `ensureGatewayQuotaReady()` before the first `eval`; it is free when nothing changed).

- [ ] **Step 4: Run to verify they pass**
  Run: `npx vitest run`
  Expected: PASS

- [ ] **Step 5: Commit** `fix: fast path admit waits for quota recovery after a Redis failover`

---

### Task 4: Quota recovery counts fast path reservations (A2, part 2)

**Files:**
- Modify: `src/gateway/fast/executeFastRequest.js` (job gets `quota`)
- Modify: `src/gateway/fast/persistWorker.js` (`persistJobs` writes quota fields)
- Modify: `src/db/admissions.js` (`ensureAdmissionIndexes`, around line 232)
- Modify: `src/db/gatewayQuotaJournal.js`
- Test: `tests/gateway/fast/executeFastRequest.test.js`, `tests/gateway/fast/persistWorker.test.js`, `tests/db/gatewayQuotaJournal.test.js`, `tests/db/admissions.test.js`

**Interfaces:**
- Consumes: `persistJobs` (Task 1).
- Job field added by `executeFastRequest`: `quota: { units: { requests, tokens, concurrent }, quota_ttl_seconds, lease_ttl_seconds, lease_token }` taken from `reservation` and `admitted.lease.leaseToken`.
- `persistJobs` writes on `gateway_requests`, only when `job.quota` is present: `$setOnInsert` `quota_units`, `quota_lease_token`, `quota_reserved_at` (= `created_at`), `quota_expires_at` (= created + `quota_ttl_seconds`), `quota_lease_expires_at` (= created + `lease_ttl_seconds`), `quota_retain_until` (= the later of the two); `$set` `quota_released_at: finished` when `job.state !== 'UNRESOLVED'`.
- New index: `{ quota_retain_until: 1 }` with `partialFilterExpression: { quota_retain_until: { $exists: true } }`.
- Produces: `listActiveFastReservations(now: Date) -> row[]` in `gatewayQuotaJournal.js`. Each row has the journal shape `recoverQuotaState` reads: `account_email, installation_id, product, reservation_id (= request_id), units, reserved_at, quota_expires_at, lease_expires_at, retain_until, lease_token, released_at`.
- `listActiveQuotaReservations(now)` returns journal rows followed by fast rows; the `MAX_ACTIVE_ENTRIES` cap applies to the total.

- [ ] **Step 1: Write the failing tests**
  - `the persist job carries the quota reservation` (executeFastRequest).
  - `persistJobs stores the quota window on the request` and `keeps the lease of an unresolved fast request` (no `quota_released_at` when state is `UNRESOLVED`).
  - `listActiveQuotaReservations merges fast path requests in journal form` (journal row plus a `gateway_requests` doc → two rows, the second mapped field by field).
  - `listActiveQuotaReservations fails closed when the combined total passes the cap`.
  - `admission indexes include the partial quota_retain_until index`.

- [ ] **Step 2: Run to verify they fail**
  Run: `npx vitest run tests/gateway/fast tests/db/gatewayQuotaJournal.test.js tests/db/admissions.test.js`
  Expected: FAIL

- [ ] **Step 3: Implement** as specified. Leave `recoverQuotaState` unchanged; it already accepts these rows.

- [ ] **Step 4: Run to verify they pass**
  Run: `npx vitest run`
  Expected: PASS

- [ ] **Step 5: Commit** `fix: quota recovery rebuilds fast path reservations`

---

### Task 5: Stop batch retry amplification (A7)

**Files:**
- Modify: `src/queue/index.js:30`
- Modify: `src/queue/worker.js:40-47`
- Test: `tests/queue/index.test.js`, `tests/queue/worker.test.js`

**Interfaces:**
- `QUEUE_ATTEMPTS = 2`, exported from `src/queue/index.js` and used as `defaultJobOptions.attempts`.
- `NON_RETRYABLE_CODES`, exported from `src/queue/worker.js`: `NO_MODELS`, `NO_IMAGE_MODELS`, `POOL_EXHAUSTED`, `NO_KEYS`, `RETRIES_EXHAUSTED`, `DEADLINE_EXCEEDED`, `EMPTY_RESPONSE` and `CREDENTIALS_UNAVAILABLE_CODE` (imported from `src/credentials/credentialFailure.js`).
- Processor rule: a result whose `code` is in `NON_RETRYABLE_CODES`, or whose `httpStatus` is 400 to 499, throws `UnrecoverableError`; any other error throws `Error`, which BullMQ retries once.

- [ ] **Step 1: Write the failing tests**
  - `queue jobs default to 2 attempts`.
  - `does not retry a job that failed because no key was free`: `runGenerate` resolves `{ error: 'x', code: 'POOL_EXHAUSTED', httpStatus: 503 }` → `UnrecoverableError`. Repeat for `RETRIES_EXHAUSTED` and `httpStatus: 429`.
  - `retries a job once after an upstream error`: `{ code: 'UPSTREAM_ERROR', httpStatus: 502 }` → plain `Error`.

- [ ] **Step 2: Run to verify they fail**
  Run: `npx vitest run tests/queue`
  Expected: FAIL

- [ ] **Step 3: Implement.** Keep the batch quota refund in the `failed` handler; it already runs for `UnrecoverableError`.

- [ ] **Step 4: Run to verify they pass**
  Run: `npx vitest run tests/queue`
  Expected: PASS

- [ ] **Step 5: Commit** `fix: batch jobs no longer retry exhausted pools up to 64 times`

---

### Task 6: Legacy key pool rotates without removing keys (A6)

**Files:**
- Modify: `src/redis/keyPool.js:102-104`
- Modify: `tests/helpers/mocks.js` (add `rpoplpush`)
- Test: `tests/redis/keyPool.test.js`

**Interfaces:**
- `getKey()` becomes `getRedis().rpoplpush(ACTIVE_LIST, ACTIVE_LIST)`: same return value (a key or null), but the key stays in the list (moved to the head). `RPOPLPUSH` is used instead of `LMOVE` so Redis below 6.2 still works.
- `returnKey` is unchanged. It is now a no-op for a key that never left the list, and it still refuses to re-add a cooled, disabled or removed key.

- [ ] **Step 1: Write the failing tests** (replace the two `rpop` tests at `tests/redis/keyPool.test.js:115-128`)
  - `getKey rotates the active list without removing the key`: `rpoplpush` called with `('gemini_keys', 'gemini_keys')`; returns its value.
  - `getKey returns null when the pool is empty`.
  - `a key cooled during use is not put back`: after `cooldownKey(key)`, `returnKey(key)` runs the guard script; with `zscore` set, the script result is 0 and no `lpush` happens. Assert on the arguments passed to `eval`, following the existing `returnKey` tests.

- [ ] **Step 2: Run to verify they fail**
  Run: `npx vitest run tests/redis/keyPool.test.js`
  Expected: FAIL

- [ ] **Step 3: Implement** the one-line change, and update the `getKey`/`returnKey` comments to say the key stays in rotation while in use.

- [ ] **Step 4: Run to verify they pass**
  Run: `npx vitest run`
  Expected: PASS (also `tests/services/orchestrator.test.js` and the stream route tests)

- [ ] **Step 5: Commit** `fix: legacy key pool no longer runs out of keys under concurrency`

---

### Task 7: JSON logs in production (B6)

**Files:**
- Create: `src/logging/loggerOptions.js`
- Modify: `src/server.js:56-64`, `Dockerfile`
- Test: `tests/logging/loggerOptions.test.js`

**Interfaces:**
- Produces: `buildLoggerOptions({ env = process.env.NODE_ENV, isTTY = process.stdout.isTTY } = {}) -> object`. It always returns `serializers: { req: serializeRequestForLog }`. It adds `transport: { target: 'pino-pretty', options: { colorize: true } }` only when `env !== 'production' && isTTY === true`.
- Dockerfile: `ENV NODE_ENV=production` before `CMD`.

- [ ] **Step 1: Write the failing tests**: `no pretty transport in production`, `no pretty transport when stdout is not a terminal` (covers Render, whose stdout is a pipe), `pretty transport for local development in a terminal`, `always uses the request serializer`.
- [ ] **Step 2: Run to verify they fail.** Run: `npx vitest run tests/logging`. Expected: FAIL.
- [ ] **Step 3: Implement**, and use `logger: buildLoggerOptions()` in `buildServer`.
- [ ] **Step 4: Run to verify they pass.** Run: `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `perf: plain JSON logs outside local development`

---

### Task 8: In-memory system flags (B6)

**Files:**
- Modify: `src/redis/systemConfig.js`
- Test: `tests/redis/systemConfig.test.js`, `tests/middleware/systemChecks.test.js`

**Interfaces:**
- Produces: `getSystemConfigCached(key: string, { maxAgeMs = 5000, now = Date.now } = {}) -> Promise<string|null>`. Values are cached per key in a `Map`, and concurrent misses share one Redis read. A failed read returns the last known value if there is one, otherwise it rethrows.
- `isMaintenanceMode()` and `isGenerationEnabled()` use `getSystemConfigCached`. `setSystemConfig(updates)` drops the cached entries for the keys it writes, so a change on this instance takes effect at once and on other instances within 5 s.
- Produces: `clearSystemConfigCache()` for tests.

- [ ] **Step 1: Write the failing tests**: `reads Redis once within 5 seconds`, `reads again after 5 seconds`, `shares one read between concurrent callers`, `keeps the last value when Redis fails`, `setSystemConfig makes the new maintenance value visible at once`.
- [ ] **Step 2: Run to verify they fail.** Run: `npx vitest run tests/redis/systemConfig.test.js tests/middleware/systemChecks.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** `src/middleware/systemChecks.js` needs no change.
- [ ] **Step 4: Run to verify they pass.** Run: `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `perf: cache maintenance and generation flags for 5 seconds`

---

### Task 9: EVALSHA for hot Lua scripts, and auto-pipelining (B6)

**Files:**
- Create: `src/redis/scripts.js`
- Modify: `src/redis/gatewayReservation.js` (`evalReserve`, `runLeaseScript`, the `eval` in `recoverQuotaState`), `src/gateway/fast/fastStore.js` (`fastAdmit` only; the `eval` inside `fastFinish`'s `MULTI` stays, because a `NOSCRIPT` inside `MULTI` fails the whole transaction), `src/redis/keyPool.js` (`evalPoolScript`, `returnKey`)
- Modify: `src/redis/client.js` (`createClient` options)
- Test: `tests/redis/scripts.test.js`, `tests/redis/client.test.js`

**Interfaces:**
- Produces: `runScript(redis, script: string, numKeys: number, ...args) -> Promise<any>`. The SHA-1 of each script is computed once and memoized by script text. It calls `redis.evalsha(sha, numKeys, ...args)` and on an error whose message starts with `NOSCRIPT` calls `redis.eval(script, numKeys, ...args)` once. When `redis.evalsha` is not a function (test mocks), it calls `redis.eval` directly, so existing tests keep working.
- `createClient` adds `enableAutoPipelining: true`.

- [ ] **Step 1: Write the failing tests**: `uses evalsha with the script's sha1`, `falls back to eval once on NOSCRIPT`, `rethrows other evalsha errors without calling eval`, `calls eval when the client has no evalsha`, `redis clients are created with auto-pipelining`.
- [ ] **Step 2: Run to verify they fail.** Run: `npx vitest run tests/redis/scripts.test.js tests/redis/client.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** and switch the listed call sites to `runScript`.
- [ ] **Step 4: Run to verify they pass.** Run: `npx vitest run`. Expected: PASS. If `GATEWAY_TEST_REDIS_URL` is available, also run the gated Redis tests.
- [ ] **Step 5: Commit** `perf: run hot Lua scripts by sha and auto-pipeline Redis commands`

---

### Task 10: Lower the global JSON body limit (B6)

**Files:**
- Modify: `src/server.js:65` (`bodyLimit: 1024 * 1024`)
- Modify: `src/routes/generate.js` (`/v1/generate` and `/v1/embeddings`), `src/routes/stream.js` (`/v1/generate/stream`), `src/routes/batch.js` (`/v1/generate/batch`)
- Test: new `tests/routes/bodyLimits.test.js`

**Interfaces:**
- Route `bodyLimit` values: `/v1/generate` and `/v1/generate/stream` keep `20 * 1024 * 1024` (base64 images and files); `/v1/generate/batch` gets `5 * 1024 * 1024`; `/v1/embeddings` uses the global 1 MiB. Gateway routes already set their own limits (`gatewayInference.js:174`) and are unchanged. Multipart uploads have their own limits and are unaffected.

- [ ] **Step 1: Write the failing tests**: register the route plugins on a bare `Fastify({ bodyLimit: 1024 * 1024 })` with their dependencies mocked, then send a 2 MiB JSON body. `/v1/generate` and `/v1/generate/stream` must not answer 413, and a route without its own limit (for example `/v1/embeddings`) must answer 413.
- [ ] **Step 2: Run to verify they fail.** Run: `npx vitest run tests/routes/bodyLimits.test.js`. Expected: FAIL (the legacy routes have no route-level limit yet).
- [ ] **Step 3: Implement** the four route options and the new global value.
- [ ] **Step 4: Run to verify they pass.** Run: `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `perf: 1 MiB default JSON body limit, larger only where attachments are accepted`

---

## Deferred until the uncommitted auth work is committed

These Phase 2 items touch `src/auth/middleware.js`, `src/auth/session.js` and `src/middleware/rateLimiter.js`, which have uncommitted changes in the main checkout. Plan them after those changes land:

- Verify the JWT once per request; import crypto statically (`middleware.js:138`).
- 15-second cache for web and legacy session plus user checks, cleared on logout, block and plan change.
- Rate limiter: in-memory limits cache and a batched MongoDB usage `$inc`.

## Out of scope for this plan

Medium and low bugs A3, A4, A5 and A8 to A12, making the fast path the default (needs A4 first), the key scheduler, Live pre-connect, the legacy stack retirement, the process split, and the developer API.
