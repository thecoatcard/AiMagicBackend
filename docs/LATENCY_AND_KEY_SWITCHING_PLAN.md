# AiMagic Backend: Latency and Rate Limit Plan

## Deployment review · 14 December 2026

Coatcard availability checks credential eligibility without taking a lease or calling the provider. Measure preflight, enrollment, session creation and first audio separately. Shared HTTP pool metrics exclude Live.

See the [deployed API reference](../docs.md) and [remaining checks](../docs/REMAINING_WORK.md) for Render revision `4639a0e`.

## Historical record

The following findings, estimates and task states apply to the original review.

Status: PROPOSED, waiting for approval. No backend code was changed for this plan.

Goal:

1. Lower end-to-end latency of the gateway (text, ask, dictation live).
2. Lower upstream rate limit (429) hits by smarter key and model use.
3. Never switch model or key while the current one works. Switch only on failure.
4. Know the real requests per second and per minute the gateway can serve.

---

## 1. Where the system runs today

| Part | Where | Note |
|---|---|---|
| API (Fastify) | Render free plan, Oregon, single instance | Cold start after idle, 0.1 CPU class limits |
| MongoDB | Atlas M0, AWS Mumbai | Shared tier, about 100 ops/s cap |
| Redis | Redis Labs, AWS Mumbai | Quota counters, key pool, model health |
| Edge | Cloudflare | Adds a hop, helps TLS |
| Upstream | Gemini API (text and Live) | Per key and per model quotas |

Main fact: API is in Oregon, both databases are in Mumbai. Every DB call crosses the Pacific (about 250 ms round trip).

---

## 2. Findings (from reading the code)

### 2.1 Too many DB round trips per request

Request path: auth, admission, Redis quota reservation, Mongo credential lease, Gemini call, usage event write, release.

| Step | Store | Approx round trips |
|---|---|---|
| Auth (session + user) | Mongo | 2 |
| Quota reserve | Redis | 1 to 2 |
| Pick key + lease (exclusive) | Mongo | 2 to 3 |
| Decrypt credential material | Mongo read per attempt | 1 per attempt |
| Cooldown / health reads | Redis | 1 to 2 |
| Usage event write | Mongo | 1 |
| Release lease / quota commit | Mongo + Redis | 2 |

Total: about 9 to 12 round trips. At 250 ms each this is 2.2 to 3 s of pure waiting before Gemini time is counted. This is the biggest latency driver.

### 2.2 Model choice restarts every request

The model chain starts again at the first model on every request. If model A is down or limited, every request first tries A, fails, then goes to B. Failure cost is paid again and again. There is no sticky "current good model".

### 2.3 Cooldown is per key, not per key and model

When a key hits 429 on one model, the whole key is cooled for 60 s for all models. Other models on that key might still have quota. This wastes capacity and pushes load on the remaining keys.

### 2.4 Random key choice

Free keys are chosen at random. No awareness of recent use, RPM window, or last error. Load is not even and a key can be hit while it is near its limit.

### 2.5 Exclusive Mongo key lease

A key is leased exclusively through Mongo for the whole call (and the whole session for Live). Effects:

- Extra Mongo writes on the hot path.
- Concurrency is capped by number of keys, not by what Gemini really allows.
- Live sessions hold one key for the full session.

### 2.6 Credentials decrypted per attempt

Each attempt reads and decrypts the credential again. No in-process cache of decrypted keys.

### 2.7 Retry handling

429 and 5xx are treated the same. `Retry-After` and quota class (per minute vs per day) are not used. A per-day exhausted key gets only a 60 s cooldown and is retried again and again.

### 2.8 Live (dictation) setup cost

Upstream Gemini Live connection starts after the client hello. That adds 4 to 5 s before audio is accepted. Android and desktop clients buffer and replay, but text still arrives late.

### 2.9 Render free tier

Idle spin down, cold start, small CPU. Good for a demo, not for a latency target.

---

## 3. Measured baselines (real URL, public endpoints, 2026-12-03)

Target: `https://aimagicbackend.onrender.com`. Load tool: `android-build/bench/bench.mjs`, from one Windows machine.

| Endpoint | Concurrency | RPS | Per minute | p50 | p95 | Errors |
|---|---|---|---|---|---|---|
| /health | 1 (sequential) | about 4 | about 240 | 245 ms | n/a | 0 |
| /health | 10 | 40 | 2,400 | n/a | n/a | 0 |
| /health | 40 | 136 | 8,175 | 284 ms | 439 ms | 0 |
| /health | 100 | 169 | 10,125 | 511 ms | 1,403 ms | 0 |
| /health | 200 | 239 | 14,348 | 802 ms | 1,329 ms | 1 timeout |
| /health/deep (Mongo + Redis) | 5 | 10 | 600 | 490 ms | n/a | 0 |
| /health/deep | 40 | 58.6 | 3,518 | 579 ms | 1,309 ms | 1 timeout |

Reading:

- Raw HTTP layer (no DB): about 170 to 240 rps (10k to 14k per minute). Latency grows after c=100, so the single small instance starts to queue.
- With DB touches (/health/deep): about 60 rps (3.5k per minute) at c=40. This is the shape of the real gateway ceiling, and the real gateway does more DB work than /health/deep.
- Sequential floor is about 245 ms, which is mostly client to Oregon network, not code.

Not yet measured: authenticated gateway calls (`/v1/ai/generate`, Live ticket plus WebSocket). Needs a test account (see section 8). Expected today: roughly 3 to 8 s per call, and total ceiling in the low tens of rps, limited by Mongo ops and key lease count, not by CPU.

---

## 4. Design principles

1. **Sticky model**: keep using the current model until it fails. Switch only on a real failure (429, 5xx, timeout, model not found). Remember the choice in process memory and Redis.
2. **Sticky key**: same rule per model. Keep a key while it succeeds.
3. **Failure aware switching**: on failure, move to the next healthy candidate, mark the failed one with a cooldown sized by the error type.
4. **No DB on the hot path unless needed**: read from memory, write behind.
5. **Fail safe**: if cache or scheduler fails, fall back to current code path.

---

## 5. Proposed changes (by phase)

### Phase 0: Measure first (no behavior change)

- Add timing marks per stage (auth, admission, lease, upstream, usage write) into structured logs and an admin stats endpoint.
- Build the authenticated benchmark (section 8).
- Output: a per-stage latency table, so each later phase is judged with numbers.

### Phase 1: Infra, biggest win for least code

| Change | Effect |
|---|---|
| Move Render service to Singapore (closest to Mumbai), or move Mongo and Redis to Oregon | Round trip about 250 ms to about 40 ms. Saves about 2 s per request |
| Render paid instance (no spin down, more CPU) | Removes cold start, higher RPS ceiling |
| Keep-alive ping while on free tier (stop-gap only) | Reduces cold start |

This phase needs a decision from the user (cost and region). Recommended: Singapore plus Starter plan.

### Phase 2: Hot path caching (code)

- Cache auth result (session id to user and plan) in process for 30 to 60 s, invalidate on logout or plan change. Removes 2 Mongo reads per request.
- Cache decrypted credential material in memory with TTL and invalidate on admin key change. Removes per attempt Mongo read and decrypt.
- Cache model config and capability policy (already Redis, add in process layer with short TTL).
- Batch usage events: write behind queue, flush every 1 to 2 s or at N items. Must flush on shutdown (SIGTERM) to avoid data loss.

Expected: from 9 to 12 round trips down to 2 to 3 (Redis quota reserve plus commit).

### Phase 3: In-process key and model scheduler

Replace random pick plus Mongo exclusive lease with an in-process scheduler (single instance today, Redis based coordination if scaled out later).

State per `(key, model)`:

- `cooldownUntil` (set by error type, below)
- sliding window counters for RPM and RPD estimates
- `inflight` count against a configured max concurrency
- `lastError`, `lastSuccessAt`

Selection rules:

1. Current sticky `(key, model)` for the operation. If healthy and under local limits, use it. **No switch.**
2. If it is cooling or over limit: pick the next key on the same model first (same quality), choose the least recently used and least loaded.
3. Only if all keys for that model are cooling: move to the next model in the chain.
4. Move back to the preferred model only after its cooldown ends and a probe succeeds (one request at a time as probe, not a stampede).

Cooldown by error type:

| Error | Action |
|---|---|
| 429 with `Retry-After` | Cool `(key, model)` until that time |
| 429 per minute quota | Cool `(key, model)` 60 s |
| 429 per day quota | Cool `(key, model)` until next quota reset |
| 5xx or timeout | Short cooldown 5 to 15 s with backoff, count towards circuit breaker |
| 404 model not found or 400 bad model | Disable model until config change, alert |
| 401 or 403 key invalid | Disable key, alert admin |

Lease: replace Mongo exclusive lease with local `inflight` accounting. Keep a Mongo or Redis record only for audit, written behind.

### Phase 4: Retry policy

- Max 2 attempts in total per request, second attempt on a different `(key, model)`.
- Do not retry non idempotent or long streaming calls after first byte.
- Jittered backoff, hard deadline per request so tail latency is bounded.
- Hedge only for dictation final text if p95 stays high (optional, off by default).

### Phase 5: Live (dictation) latency

- Pre-connect: when the ticket is issued, start the upstream Gemini Live connection right away, not after client hello. Hides 4 to 5 s of setup.
- Keep a small warm pool of upstream sessions per profile when load justifies it (optional).
- Keep the server frame limits (50 frames/s, 256 KiB/s) and tell clients (already paced in Android 0.1.29).
- Pick the Live key through the same scheduler, with its own `(key, live model)` state.

### Phase 6: Capacity protection

- Admission control: a global in-flight cap and a queue with short timeout, return 429 with `Retry-After` early instead of stalling.
- Per user concurrency cap to stop one user burning all keys.
- Fastify tuning: keep-alive, `connectionTimeout`, compression off for small JSON, Mongo pool size and Redis pipeline for multi command steps.

---

## 6. Expected results (targets, to be proven by benchmark)

| Metric | Today (estimate) | After Phase 1 to 2 | After Phase 1 to 5 |
|---|---|---|---|
| Gateway text latency p50 (server side overhead) | 2.5 to 3.5 s | 0.6 to 1.0 s | 0.2 to 0.5 s |
| Live first usable text after speech start | 4 to 5 s setup | 4 to 5 s | under 1.5 s |
| Upstream 429 rate | baseline | similar | much lower (sticky plus per model cooldown) |
| Gateway ceiling (authenticated, mock upstream) | low tens rps | 80 to 150 rps | 150 to 300 rps on Starter |

These are goals. Final numbers will come from the benchmark, not from this table.

---

## 7. Risks and rollback

| Risk | Mitigation |
|---|---|
| In process state lost on restart | State is only a cache. Rebuild from Redis config. Cooldowns also mirrored to Redis (write behind) |
| Several instances later disagree | Single instance now. Before scaling out, move counters to Redis scripts |
| Write behind loses usage events on crash | Flush on SIGTERM, small batch window, spool to Redis list before ack for billing critical events |
| Quota accounting drift | Keep Redis reservation as is (source of truth for user quota). Only the key lease path changes |
| Stale auth cache after plan change | Short TTL, explicit invalidate on plan, logout, ban |
| Bad scheduler bug blocks traffic | Feature flag `GATEWAY_SCHEDULER=legacy|v2`, instant rollback by env var, no deploy |

Each phase ships behind a flag, with tests, and is deployed alone so a regression is easy to find.

---

## 8. Test and benchmark plan

### 8.1 Unit and integration tests (`cd AiMagicBackend; npm test`)

- Scheduler: sticky choice stays until failure, next key before next model, cooldown by error type, probe back to preferred model, all keys cooling gives clean error.
- Auth cache: invalidate on plan and logout.
- Write behind: flush on shutdown, no event lost on normal exit.
- Regression: existing gateway tests must pass unchanged.

### 8.2 Real URL benchmark (requests per second and per minute)

Tool: `android-build/bench/bench.mjs` (extend for POST with auth header).

| Test | What it shows |
|---|---|
| Public: /health, /health/deep | HTTP and DB ceiling (done, section 3) |
| Authenticated read: `/v1/quota`, `/v1/usage/services` | Auth plus Mongo cost per request |
| Authenticated gateway text: `/v1/ai/generate` with a tiny prompt | Real end to end latency and RPS |
| Live: ticket issue rate, then N parallel WebSocket sessions with short audio | Live capacity and connect time |
| Ramp: concurrency 1, 5, 10, 20, 40, 80 for 20 s each | Find the knee and error onset |

Safety for the real backend and real keys:

- Use one dedicated test account on the free plan, with a low quota, and a bounded request count. Real Gemini calls use real quota, so the run is capped (for example 300 text calls).
- For the ceiling test (RPS limit of our own code), prefer a mock upstream mode (`GATEWAY_UPSTREAM=mock`, only enabled for the test account or a staging service) so we measure our gateway and databases without burning Gemini quota.
- Report: RPS, per minute, p50, p95, p99, error codes, and per stage timing.
- Run before and after each phase and keep the results in `docs/benchmarks/`.

### 8.3 Acceptance

- No increase in failed requests.
- p50 and p95 better than the baseline for every phase, or the phase is reverted.
- 429 count from upstream per 1000 requests goes down.
- Model switch count per 1000 requests goes down (sticky works).

---

## 9. What I need from you to start

1. Approve this plan (or tell me which phases to skip).
2. Region and cost decision for Phase 1 (Render Singapore plus Starter plan recommended).
3. A test account token (or permission to create one) for authenticated benchmarks, and the cap on real Gemini calls.
4. Permission to add the mock upstream flag for the benchmark.
5. Separate pending item: set `GITHUB_TOKEN` on the Render service so the Apps page stops returning 403.

Suggested order: Phase 0, then 2, 3, 4, 5 (code, low cost), with Phase 1 whenever the infra decision is made, because it gives the largest single latency gain.

---

## 10. Measured after the first deploys (2026-12-03, real URL, authenticated)

Account: owner test login, `dictation_cleanup`, real Gemini calls (about 70 in total).

Per request stage cost on the server (one Mongo or Redis round trip is about 236 ms, because the API is in Oregon and the stores are in Mumbai):

| Stage | Before | After commits 75fb3bc and 6bbd37f |
|---|---|---|
| admission insert | 236 | 236 |
| quota reserve | 700 | 468 |
| confirm + claim | 472 | 237 |
| first key lease | 0 (parallel) | 0 (parallel) |
| attempt record | 236 | 236 |
| usage event + attempt finish | 472 | 472 |
| admission final state | 236 | 236 |
| Total DB overhead | about 2.35 s | about 1.9 s |

Provider time is bimodal: 0.8 to 1.9 s for most calls, but 6 to 24 s for some calls on `gemini-3.5-flash-lite` with one attempt and no error. This is the largest single latency source now, and it is on the provider side.

Result of the experiment: `thinkingBudget: 0` makes the model chain answer 502 for every request, so it cannot be a server default.

Gateway throughput on the real URL (authenticated, one account): the per account limit allows 4 concurrent `short` requests, the rest get 429 QUOTA_EXCEEDED (15 of 24 at c=8). Capacity of the whole gateway needs several accounts and a mock upstream.

## 11. Requested architecture: AI first, queue, async persistence

Rules from the owner:

1. The request path only verifies the user and the limit, from Redis (active user cached with a TTL). No database read or write in the request path.
2. After the AI answer, the result and usage are pushed to a queue.
3. A background worker persists them to MongoDB.
4. The request never waits for a database write, read or confirmation from the worker.

### 11.1 Request path (target, 2 Redis round trips before the provider call, 0 database calls)

| Step | Today | Target |
|---|---|---|
| Auth (installation, user) | Mongo x2, now cached 15 s in process | Redis hash `auth:{installation}` with TTL, filled by the worker or on login, process cache in front |
| Idempotency + admission | Mongo insert | One Redis Lua call: idempotency key (SET NX with payload hash) and quota reserve together |
| Confirm + claim | Mongo write | Removed. State lives in the Redis request record |
| Provider key lease | Mongo findOneAndUpdate | In-process lease with Redis `SET NX PX` only when more than one instance runs |
| Credential material | Mongo read + decrypt per attempt | Decrypted key cached in process memory, short TTL, refreshed by the worker |
| Attempt record, usage event, final state | Mongo x4 | One queue job, written after the response is sent |
| Quota journal for failover | Mongo write before every reserve | Part of the queue job (async) |

### 11.2 Queue

- Redis Stream `gateway:persist` with a consumer group. Job = one JSON document with admission, attempts, usage event, final state.
- The route sends the response first, then runs `XADD`. If `XADD` fails, the job goes to an in-process retry buffer (bounded) and a local spool.
- Worker: reads with `XREADGROUP`, writes to Mongo with idempotent upserts keyed by `request_id` and `attempt_id` (replay safe), then `XACK`. Failed jobs retry with backoff, then go to a dead letter stream and raise an alert metric.
- Pending entries of a dead consumer are reclaimed with `XAUTOCLAIM`.
- Backlog metric exposed on `/health/deep`.

### 11.3 What changes for other features

| Feature | Change |
|---|---|
| `GET /v1/ai/requests/:id` status | Read Redis request record first, Mongo as fallback after it expires |
| Reconciliation worker | Scans Redis records that are still `DISPATCHING` after a timeout, then writes the final state |
| Usage and quota pages | Eventually consistent, delay equals queue lag (target under 5 s) |
| Live sessions | Same pattern for admit and finalize. Done after text, as a second step |

### 11.4 Risks (decisions needed from the owner)

| Risk | Detail | Proposed handling |
|---|---|---|
| Redis becomes the only copy until the worker drains | A Redis data loss or failover loses jobs not yet persisted. Redis Labs free plan has weak persistence | Short drain target, AOF if the plan allows, quota rebuild stays possible from Mongo, accept loss of a few seconds of usage rows in a hard failure |
| Response sent before the job is queued | A crash in between loses one usage row | Spool to local disk is not durable on Render free. Accept, or queue first (costs one Redis round trip, about 236 ms) |
| Decrypted provider keys in process memory | Larger blast radius if memory is dumped | TTL 5 min, never logged, same process already decrypts per call |
| Auth cache | Block and revoke take effect after the TTL | TTL 15 s, explicit invalidate on block, revoke, plan change |
| Payload conflict detection | Needs the payload hash in the Redis record | Hash stored with the idempotency key |

### 11.5 Rollout

1. Build behind `GATEWAY_FAST_PATH=1` (default off). Old path stays as is, rollback is one env change.
2. Unit tests for the Lua script, the job writer, the worker replay safety, and the status fallback.
3. Deploy with the flag off, then turn it on for the owner test account only, compare timings, then for all.
4. Re-run the authenticated benchmark. Expected server overhead: from about 1.9 s to about 0.5 s (two Redis round trips), plus the provider time.
