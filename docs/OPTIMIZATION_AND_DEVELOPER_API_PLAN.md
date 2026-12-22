# AiMagic Backend: Bugs, Architecture, Latency Plan v2 and Developer API Plan

## Deployment review · 14 December 2026

Chat completions, embeddings, model discovery, key management and OpenAPI downloads are implemented. Access depends on runtime settings and account eligibility. Shared hourly caps can be observed in shadow mode before enforcement.

See the [deployed API reference](../docs.md) and [remaining checks](../docs/REMAINING_WORK.md) for Render revision `4639a0e`.

## Historical record

The following findings, estimates and task states apply to the original review.

Status: PROPOSED. No code was changed for this document.
Date: 2026-12-08. Code read at commit `09defd0`.

Method: every finding below was read in the source. Each one names the file and line. Where a number
comes from outside the code (region round trip, Atlas tier), the source is named. Items that depend on
production settings I could not see are marked **check in production**.

Parts:

- A. Verified bugs
- B. Architecture issues
- C. Latency plan v2
- D. Developer API platform (user API keys, OpenAI-style API, docs portal)
- E. Decisions needed from the owner

---

## A. Verified bugs

Severity: **High** loses data or money, or fails real traffic today. **Medium** fails under load,
scale-out or a specific sequence. **Low** is wrong but harmless.

### A1. Fast path persist worker cannot keep up, and the stream silently drops usage records (High)

- `src/gateway/fast/persistWorker.js:140` handles stream entries one at a time
  (`for (...) await handle(...)`).
- Each job does at least 3 sequential MongoDB writes: `gateway_requests` upsert, then per attempt an
  attempt upsert and `appendGatewayUsageEvent` (`persistWorker.js:31-80`).
- With the API in Oregon and MongoDB in Mumbai (about 250 ms per round trip, from
  `docs/LATENCY_AND_KEY_SWITCHING_PLAN.md`), one worker persists roughly 1 to 2 jobs per second.
- `src/gateway/fast/fastStore.js:89` adds jobs with `XADD ... MAXLEN ~ 200000`. Redis trims the oldest
  entries when the cap is hit **whether or not the consumer group has acknowledged them**.

Impact: when fast path traffic stays above about 1 to 2 requests per second, the backlog grows. After
200,000 entries, unpersisted usage events (the billing and analytics record) are deleted without any
log line.

Fix: persist in batches with `bulkWrite` (one round trip per 20 to 100 jobs), run a few batches in
parallel, alert when the backlog passes a threshold, and never trim entries that are still pending
(trim only up to the oldest pending id, or apply backpressure instead).

### A2. Fast path quota is not failover-safe and is invisible to recovery (High)

- The database path reserves quota through `reserveWithRecovery` (`src/redis/gatewayReservation.js:225-266`).
  It writes a MongoDB journal entry first, and it refuses traffic (`recovering`) on a Redis instance
  that has no ready key.
- The fast path calls the plain `RESERVE_GATEWAY_QUOTA_LUA` inside `ADMIT_LUA`
  (`src/gateway/fast/fastStore.js:35`). It writes no journal entry and has no ready-key guard.

Impact: after a Redis failover, flush or eviction, fast path accounts start again from zero quota
while database path accounts are held back. Journal recovery rebuilds only database path
reservations, so fast path usage inside the current hour is lost from the counters.

Fix: add the ready-key guard to `ADMIT_LUA`, and on recovery rebuild counters from the persisted fast
path jobs (or from a small Redis-to-Mongo journal written by the persist worker).

### A3. Two key-lease systems that cannot see each other (Medium)

- Database path and Live leases: MongoDB `gateway_lease` (`src/db/credentials.js:196-237`,
  `src/gateway/live/liveDurability.js:104`).
- Fast path leases: in-process Map in `src/gateway/fast/keyRing.js:51-61`. The ring's id list
  (`listSelectableGatewayCredentialIds`, `credentials.js:265`) does not filter out MongoDB leases.

Impact: a Live session (always the MongoDB lease) and a fast path request can hold the same provider
key at the same time. The code comments promise exclusive leases; that promise only holds when every
request is on the same path in the same process.

Fix: one lease authority. See C, Phase 4 (key scheduler).

### A4. Idempotency is split between Redis (24 h) and a permanent MongoDB unique index (Medium, latent)

- Fast path idempotency lives in Redis for `REQUEST_TTL_SECONDS = 24h` (`fastStore.js:11`).
- `gateway_requests` has a permanent unique index on the scoped idempotency key
  (`src/db/admissions.js:233-235`). The persist worker writes into this same collection.

Impact, two cases:

1. A client reuses an idempotency key after 24 h on the fast path. The request runs again, then
   `persistJob` hits a duplicate-key error, is retried 5 times and goes to the dead stream. Its
   attempts and usage events are never written.
2. The owner toggles the fast path while a client retries. The retry is checked against the other
   store, so the same request can run twice and be charged twice.

How often this happens depends on how clients generate keys (random per request makes case 1 rare).

Fix: one idempotency store per request id, the same retention in both stores, and a persist worker
that treats a duplicate key as "already persisted, compare payload hash" rather than an error.

### A5. Live session setup does not fall back to another key (Medium)

`src/gateway/live/liveDurability.js:104-106` takes the lease only for the key picked during prepare. If
another request took that key in between, setup returns `unavailable` (HTTP 503). The HTTP path
handles the same race by taking any other free key (`src/gateway/executeGatewayRequest.js:150-159`).

Fix: same fallback as the HTTP path.

### A6. Legacy key pool removes keys from rotation while they are in use (High for legacy routes)

- `getKey()` is `RPOP` (`src/redis/keyPool.js:103`). The key is out of the list until `returnKey`.
- When concurrent legacy requests outnumber keys, `getKey()` returns null and `runGenerate` answers
  `NO_KEYS` (503) and emails the admin "no keys" (`src/services/orchestrator.js:134-139`), even though
  every key is healthy.
- If the process dies between `RPOP` and `returnKey`, the key is gone from rotation until the next
  restart sync (`restoreExpiredKeys` only restores the cooldown set).

Fix: rotate with an index or `LMOVE` to the tail instead of removing, and count in-flight use
separately.

### A7. Batch jobs retry up to 64 provider calls each (High)

- Queue default `attempts: config.maxRetries` (8) (`src/queue/index.js:30`).
- Each job calls `runGenerate` (`src/queue/worker.js:40`), which already retries up to
  `MAX_RETRIES` (8) attempts.
- Every error except 400/401/403 is rethrown, so `POOL_EXHAUSTED`, `NO_KEYS`, 429 and deadline
  failures are retried by BullMQ too. Each retry also runs the hivemind embedding call again.

Impact: one failing prompt can make up to 64 provider calls. During a rate-limit storm this makes
the storm worse.

Fix: `attempts: 2` at the queue level, no queue retry for pool or key exhaustion, and one shared
deadline.

### A8. Database path fallback always picks the lowest key id (Low to Medium)

`acquireGatewayCredential` without an id sorts by `credential_id: 1` (`src/db/credentials.js:226`), so
every fallback lease goes to the same first free key. That key reaches its provider rate limit first.

Fix: least recently used or random choice, like the ring.

### A9. Scheduled jobs run once per instance (Medium when scaled)

These have no leader lock: daily summary email (`src/index.js:317`), subscription cleanup (`:353`),
log cleanup (`:381`), and the key health sweep (`:168`, `src/gateway/keyHealthSweep.js`). Only daily
rotation has a lock (`src/services/dailySnapshot.js:254-271`).

`docker-compose.yml:25` says `scale up: docker compose up --scale api=3`. Doing that sends 3 daily
emails and runs 3 key sweeps. It also breaks the in-process key ring (A3).

Fix: Redis leader lock per job, or move the jobs to one worker process.

### A10. `model_used` reports the requested alias, not the model that answered (Low)

`src/routes/gatewayInference.js:81` and `:213` return `payload.model` (for example `text_fast`). After a
fallback the client cannot tell which provider model answered.

### A11. Fast path choice is read twice per request (Low)

The key is picked under one fast path decision (`src/gateway/gatewayWiring.js:80`) and executed under a
second one (`src/routes/gatewayInference.js:204`). If the owner toggles the setting between the two
reads, a ring-picked key runs on the database path. It is harmless today but makes A3 worse. Read once
and pass it down.

### A12. Daily limit window is rolling, reports use the IST calendar day (Low)

The legacy daily counter expires 24 h after the first request (`src/middleware/rateLimiter.js:33`),
while summaries and snapshots use the IST calendar day. Users see the reset time move around.

---

## B. Architecture issues

### B1. MongoDB on the request path, across regions

Sequential MongoDB round trips for one `/v1/ai/generate` call on the database path, from
`executeGatewayRequest.js` and `gatewayReservation.js`:

| Step | Store | Code |
|---|---|---|
| Admission insert (majority) | Mongo | `createOrGetAdmission` |
| Quota journal record (majority) | Mongo | `reserveWithRecovery`, `gatewayReservation.js:246` |
| Quota reserve | Redis | Lua |
| Claim and first lease, in parallel (majority) | Mongo | `executeGatewayRequest.js:162-172` |
| Attempt insert and lease-remaining check, in parallel | Mongo + Redis | `:187-197` |
| Credential read and decrypt | Mongo | `geminiTextAdapter.js:78` |
| Provider call | Gemini | |
| Usage event, attempt finish, state change | Mongo, 3 sequential | `persistOutcome`, `:239` |

That is 8 sequential MongoDB round trips per request, most with majority write concern. At about
250 ms each that is about 2 s before and after the provider call. The fast path removes all of them
but is off unless the owner turns it on (`src/config.js:44-55`, `fastPathFlag.js`).

### B2. One provider key serves one request at a time

Both lease systems are exclusive. A key is held for the whole provider call (up to 120 s for streams,
`capabilityPolicy.js:58-61`), and Live holds it for the whole session. So:

- the whole platform can run at most N calls at once, where N is the number of active keys for the
  product
- the next request gets 503 `unavailable` even when every key has quota left
- Gemini allows many concurrent requests per key; the real limits are per-key RPM, TPM and RPD

This is the biggest capacity limit, and it blocks a public developer API (D): outside developers
would take the leases first-party apps need.

### B3. Single-process assumptions

These only work with one instance: the in-process key ring and its leases, the 15 s in-process auth
cache (`auth/v2Session.js:22-31`), the pending finish and release sets, and the scheduled jobs (A9).
The compose file suggests scaling anyway.

### B4. Two complete AI stacks

| | Legacy `/v1/generate`, `/v1/stream`, `/v1/batch` | Gateway `/v1/ai/*` |
|---|---|---|
| Keys | Redis list pool (`keyPool.js`) | MongoDB `credentials` plus ring |
| Limits | Requests per minute and per day (`rateLimiter.js`) | Hourly requests, tokens, concurrency per profile |
| Logs | `requests`, `errors` | `gateway_usage_events`, `gateway_requests` |
| Retry logic | `orchestrator.js`, `routes/stream.js` (duplicated) | `gatewayWiring.js` |

Every fix is made twice, analytics are split across collections, and the two stacks fight over the
same provider keys without knowing about each other.

### B5. Background work inside the API process

The BullMQ worker (`WORKER_CONCURRENCY=20` in the local `.env`), persist worker, reconciliation, key
sweep, snapshots and alert jobs all share the event loop with live requests.

### B6. Smaller costs on every request

| Issue | Code |
|---|---|
| `pino-pretty` transport always on, also in production | `src/server.js:57-62` |
| JWT checked twice on web and legacy sessions | `auth/middleware.js:47` and `auth/session.js:88` |
| `await import('crypto')` on every web AI request | `auth/middleware.js:138` |
| Uncached MongoDB `getUser` on every web and legacy request | `auth/middleware.js:122`, `:163` |
| Redis read of `maintenance_mode` on every `/v1` request | `middleware/systemChecks.js:7` |
| Rate limiter: Redis GET then EVAL (2 round trips) plus a MongoDB `$inc` per request | `middleware/rateLimiter.js:64-90` |
| 21 `eval` call sites send the full Lua text each time (reserve script is about 2.5 KB) instead of EVALSHA | `grep eval` in `src` |
| Global 20 MB JSON body limit; base64 parsed on the event loop | `server.js:65` |
| Legacy hivemind adds a blocking embedding call before generation when on | `orchestrator.js:73-89` |
| Dockerfile sets no `NODE_ENV=production` | `Dockerfile` |

### B7. Infrastructure (from `docs/LATENCY_AND_KEY_SWITCHING_PLAN.md`, **check in production**)

API on Render free (Oregon), MongoDB Atlas M0 and Redis in Mumbai. M0 has shared CPU, op limits and
512 MB of storage, and GridFS tool downloads (`routes/tools.js:98-111`) live in that same storage.

---

## C. Latency plan v2

Each phase ships behind a flag, with a before and after benchmark, and is reverted if p50 or p95 gets
worse.

### Phase 0: Measure (1 day)

- Per-stage timing already exists (`[gateway] timing` and `fast timing` logs). Send it to a
  Prometheus histogram per stage.
- Add a mock upstream (`GATEWAY_UPSTREAM=mock`, staging only) so the gateway's own ceiling can be
  measured without spending Gemini quota.
- Run an authenticated benchmark at concurrency 1, 5, 10, 20, 40 and 80, and keep results in
  `docs/benchmarks/`.

### Phase 1: Infrastructure (owner decision)

Put the API and both databases in the same region (Singapore next to Mumbai, or move the databases).
About 250 ms becomes about 2 to 40 ms per round trip. Use a paid instance with no spin-down.

### Phase 2: Quick code wins (1 to 2 days, low risk)

1. JSON logs in production; `pino-pretty` only when `NODE_ENV !== 'production'`. Set `NODE_ENV` in
   the Dockerfile.
2. Cache `maintenance_mode` and `generation_enabled` in memory with a 5 s refresh, the same pattern as
   `fastPathFlag.js`.
3. Web and legacy sessions: verify the JWT once, import crypto statically, and cache the session plus
   user check for 15 s like `validateInstallationAccessToken` does. Clear it on logout, block and plan
   change.
4. Register Lua scripts with `defineCommand` (EVALSHA) and turn on ioredis `enableAutoPipelining`.
5. Rate limiter: keep the limits in memory for 60 s, one Redis call per request, and batch the
   MongoDB usage `$inc` (count in Redis, flush every minute).
6. Lower the global body limit to 1 MB and keep the larger limit only on attachment routes.

### Phase 3: Fast path as the default for HTTP gateway calls (3 to 5 days)

Fix these first: A1 (batched persist and backpressure), A2 (ready guard and recovery), A4 (one
idempotency store) and A11. Then turn the fast path on for everyone, and keep the database path as a
flag for rollback. Request path becomes: auth from cache, one Redis admit, provider call, response.
MongoDB writes happen after the response.

### Phase 4: Key scheduler (replace exclusive leases) (1 to 2 weeks)

Fixes B2, A3, A5 and A8.

- Each (key, model) pair has an in-flight budget (configurable, start with 4 to 8) and rolling RPM
  and TPM counters in Redis (Lua), so it also works with more than one instance.
- Choice: keep the current key while it works (sticky). Otherwise pick the least loaded key on the
  same model, and change model only when every key for that model is cooling.
- Cooldown by error type: use `Retry-After` when present; per-minute 429 cools for 60 s; per-day 429
  cools until the quota reset; 5xx gets a short backoff; 401/403 quarantines the key.
- Live sessions count as one in-flight slot on their key instead of holding it exclusively.
- Give each product a share of key capacity so the developer API (D) can never starve
  web, flow, dictation and interview.

### Phase 5: Live setup (2 to 4 days)

- Start the upstream Gemini Live connection when the ticket is issued, not after the client hello.
  The current plan doc measures 4 to 5 s of setup.
- Move Live admission onto the Redis admit plus persist queue pattern. It currently does 6 or more
  sequential MongoDB writes before connecting.

### Phase 6: Legacy stack (1 week)

Fix A6 and A7 now if clients still call the legacy routes. Then route `/v1/generate`, `/v1/stream` and
`/v1/batch` through the gateway executor and retire `keyPool.js`, `orchestrator.js` and the duplicated
retry code in `routes/stream.js`. Keep one usage collection.

### Phase 7: Process split and scale-out (3 to 5 days)

Move the BullMQ worker, persist worker, reconciliation, sweeps and crons to a worker service with a
leader lock (A9). Only then run more than one API instance.

### Targets (to be proven by Phase 0 benchmarks)

| Metric | Now (from plan doc estimates) | After Phases 1 to 3 | After Phases 1 to 5 |
|---|---|---|---|
| Gateway overhead before the provider call, p50 | 2 to 3.5 s | under 150 ms | under 100 ms |
| Concurrent provider calls | number of keys | number of keys | keys times in-flight budget |
| Live first text after speech | 4 to 5 s setup | 4 to 5 s | under 1.5 s |

---

## D. Developer API platform

### D0. Access: premium users only (decided 2026-12-08)

- Only accounts with `plan: 'premium'` (and staff) can create keys or call `/api/v1`.
- Free users see the Developers page with the docs and an "Upgrade to premium" prompt in place of
  the Create key button. Docs stay public so developers can evaluate before upgrading.
- Downgrade or premium expiry suspends the account's keys; they are not deleted. Upgrading again
  restores them. `revertExpiredPremiums` (`src/db/users.js`, called from `src/index.js`
  `cleanupExpiredSubscriptions`) and the admin plan change must clear the key caches (D4) so
  suspension takes effect within seconds, not at cache expiry.
- No billing is needed in phase 1: the premium plan is the price. Per-key token counts are still
  stored (D7) so usage-based pricing can be added later.

### D1. What a user gets

A signed-in premium user opens a **Developers** page in the web app and can:

1. Create an API key with a name, see it **once**, and copy it.
2. List keys (name, prefix `aim_live_ab12…`, created, last used, status), then revoke or rotate them.
3. Call the API from their own product with any OpenAI SDK by changing the base URL.
4. See usage per key and per day.
5. Read the API docs online and download them (OpenAPI YAML or JSON, Markdown guide, Postman collection).

### D2. API surface: OpenAI-compatible (decided 2026-12-08)

Decision: copy OpenAI's request and response format. Developers can then use the official
OpenAI SDKs in every language, plus LangChain, LlamaIndex and Vercel AI SDK, with no custom client.
Many providers, Gemini included, offer an OpenAI-compatible endpoint for this reason.

Base URL: `https://<backend>/api/v1`. A separate prefix is required because `/v1/models` and
`/v1/embeddings` already exist for the web app (`routes/models.js`, `routes/generate.js`).

| Method and path | Purpose | Phase |
|---|---|---|
| `POST /api/v1/chat/completions` | Chat, `stream: true` gives SSE chunks ending in `data: [DONE]` | 1 |
| `POST /api/v1/embeddings` | Embeddings | 1 |
| `GET /api/v1/models` | Models this key may use | 1 |
| `POST /api/v1/audio/speech` | Text to speech (maps to the speak adapter) | 2 |
| Function calling (`tools`, `tool_choice`) | Client-defined functions mapped to Gemini function declarations | 2 |
| `GET /api/v1/openapi.json`, `/openapi.yaml` | Public, machine-readable docs | 1 |

Phase 1 limits: no client-defined function calling (today's gateway only accepts server-named tools,
`geminiRequestOptions.js`), so a request with `tools` gets a clear 400. Images are accepted as data
URLs within the existing attachment limits.

Example a developer would write:

```js
import OpenAI from "openai";
const client = new OpenAI({ apiKey: process.env.AIMAGIC_API_KEY, baseURL: "https://<backend>/api/v1" });
const r = await client.chat.completions.create({ model: "aimagic-fast", messages: [{ role: "user", content: "Hi" }] });
```

Models are exposed as stable aliases (decided 2026-12-08): `aimagic-fast`, `aimagic-pro`,
`aimagic-embed`, `aimagic-tts`. They are mapped on the server through the existing model routing
(`src/gateway/modelRouting.js`, owner-editable), so provider model changes never break customers.

- Provider model names are never returned: `GET /api/v1/models`, the `model` field in responses and
  stream chunks, and error messages all use the alias. Upstream error text is replaced with
  AiMagic wording before it reaches the developer.
- An unknown model name gets a 404 `model_not_found` error listing the valid aliases.
- Fallback between provider models stays inside an alias, so the alias in the response is always the
  one the developer asked for (unlike A10, where the internal apps see the alias but cannot learn the
  model actually used).
- Each alias has a documented contract in the docs: context size, max output tokens, input types
  (text, images), and whether it streams. Changing the provider model behind an alias must keep that
  contract; a change that breaks it ships as a new alias (for example `aimagic-fast-2`) with a
  deprecation notice for the old one.

### D3. Key format and storage

- Format: `aim_live_` followed by 32 random bytes in base62 (about 43 characters). A fixed prefix lets
  GitHub secret scanning and our own log scanners find leaked keys.
- Stored in a new collection `developer_api_keys`: `key_id` (UUID), `account_email`, `name`,
  `prefix` (first 12 characters, for display), `hash` (HMAC-SHA256 of the key with a server pepper
  from the environment), `scopes` (`chat`, `embeddings`, `speech`), `created_at`, `last_used_at`,
  `expires_at` (optional), `revoked_at`, `limits` (optional owner override).
- Indexes: unique on `hash`, and on `account_email`.
- The full key is returned once, at creation, and never stored or logged. The request log
  serializer already drops headers (`logging/requestSerializer.js`), and this is covered by a test.
- At most 10 active keys per account (my call; adjustable).

### D4. Authentication path

- In `authenticate`, a bearer token that starts with `aim_` takes the API key branch. It is accepted
  only on `/api/v1/*`, and session JWTs are not accepted there.
- Lookup: HMAC the key, read from an in-process cache (30 s), then Redis (5 min), then MongoDB. Revoke
  and rotate delete the Redis entry and publish on a Redis channel so every instance clears its
  in-process entry at once.
- The cached record includes the account's plan and status. A key whose account is not premium (and
  not staff) or not active is rejected with 403 `{ "error": { "type": "permission_error", "code":
  "premium_required" } }`.
- The result sets `request.user = { email, role, plan, product: 'api', installationId: key_id, apiKeyId }`.
  Because the gateway quota is already scoped by installation (`gatewayReservation.js:keysFor`), each
  key gets its own quota with no change to the Lua.
- `last_used_at` is written at most once a minute per key, through Redis and the persist queue.

### D5. Limits and quota

- New capability product `api` in `capabilityPolicy.js`, with profiles `api_chat` (stream),
  `api_generate`, `api_embed` and `api_speak`.
- Two reservations per request: per key (installation scope) and per account (sum across keys), so
  creating more keys does not multiply the allowance.
- One tier, premium (values for the owner to set): for example 60 RPM, 2,000 requests per day and an
  hourly token cap per account. The owner can override limits per account from the admin page.
- OpenAI-style headers on every reply: `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`,
  `x-ratelimit-reset-requests` and the token versions. A limit hit returns 429 with `Retry-After`.
- Errors use OpenAI's shape: `{ "error": { "message", "type", "code" } }`.

### D6. Execution

- The developer API runs on the fast path only (C, Phase 3): no MongoDB on the request path.
- A translator turns OpenAI `messages` into the gateway input (`systemInstruction`, `history`, `text`,
  images) and maps `temperature`, `max_tokens` (capped by the profile) and `response_format`.
- The streaming translator turns gateway SSE events into OpenAI `chat.completion.chunk` events.
- `Idempotency-Key` stays optional for developers. The server generates one when it is missing.
- The key scheduler's per-product share (C, Phase 4) caps how much provider capacity the `api` product
  can use.

### D7. Usage and billing

- Add `api_key_id` to `gateway_usage_events` and to fast path persist jobs.
- Console usage: requests, tokens and errors per key per day, read from `gateway_usage_events`
  through a daily rollup collection so dashboards never scan raw events.
- No separate billing in phase 1: access is part of the premium plan (D0). Token counts per key are
  kept so usage-based pricing can be added without changing the data.

### D8. Documentation portal

- The source of truth is an OpenAPI 3.1 spec generated from Fastify route schemas with
  `@fastify/swagger`, so the docs cannot drift from the code. A test fails when a route has no schema.
- Served publicly at `GET /api/v1/openapi.json` and `/openapi.yaml`.
- Frontend `/developers/docs` renders it with an open-source reference viewer (Scalar or Redoc), plus
  hand-written guides: quickstart (curl, Node, Python with the OpenAI SDK), authentication, streaming,
  errors, rate limits, models, changelog and versioning policy.
- Downloads on the docs page: OpenAPI YAML, OpenAPI JSON, a Markdown guide built from the spec, and a
  Postman collection built from the spec at build time.

### D9. New backend endpoints for the console (session-authenticated, under `/v1`)

| Method and path | Purpose |
|---|---|
| `GET /v1/developer/keys` | List my keys (no secrets) |
| `POST /v1/developer/keys` | Create; returns the full key once |
| `POST /v1/developer/keys/:id/rotate` | New secret, old one revoked (optionally after a grace period) |
| `DELETE /v1/developer/keys/:id` | Revoke |
| `GET /v1/developer/usage?from&to&key_id` | Usage rollup |
| `GET /v1/admin/developer/keys` (owner) | All keys, disable a key or an account, override limits |

Every create, rotate, revoke and admin action is written to `audit_log`.

### D10. Frontend pages (AiMagicFrontend, Next.js app router)

`src/app/developers/page.tsx` (overview and quickstart), `developers/keys`, `developers/usage` and
`developers/docs`. A premium user who opens the page for the first time sees a short quickstart and
a "Create key" button. A free user sees the same quickstart and docs with an "Upgrade to premium"
button that opens the existing payment flow.

### D11. Security and abuse

- Keys are server-side secrets: CORS is off on `/api/v1` so keys are not used from browsers (my call;
  can be relaxed later).
- Optional per-key IP allowlist (phase 2).
- Per-account spend or token cap, and automatic suspension on abuse signals (very high error rate,
  repeated provider safety blocks).
- Block and plan changes clear key caches immediately (pub/sub, D4).

### D12. Dependencies and risks

- **Must land first:** C Phase 3 (fast path) and Phase 4 (key scheduler with per-product shares).
  Without them, public traffic takes the exclusive key leases (B2) and the apps start returning 503.
- **Provider terms, check before launch:** reselling access built on a pool of rotated provider keys
  may conflict with the provider's terms of service. Read the current Gemini API terms, and consider
  dedicated paid-tier keys for the `api` product.
- Fixing A1 is required before billing is based on usage events.

### D13. Rollout

1. Flag `DEVELOPER_API_ENABLED=false` by default.
2. Private beta: owner approves a few premium accounts on the admin page.
3. Public launch after a week of beta with no quota or persist incidents.

### D14. Tests

Key create, hash and lookup; free accounts cannot create or use keys; premium expiry and admin
downgrade suspend keys within seconds and upgrade restores them; revoked keys rejected within 1 s on every instance; per-key and per-account
quota; OpenAI SDK contract tests (chat, stream, embeddings) against the mock upstream; OpenAPI spec
covers every `/api/v1` route; no key value ever appears in logs.

---

## E. Decisions needed from the owner

1. ~~Who gets the developer API and what it costs~~ **Decided 2026-12-08: premium users only, included
   in the premium plan, no separate billing in phase 1 (D0).** Still open: the premium limit values in D5.
2. ~~API style~~ **Decided 2026-12-08: OpenAI-compatible (D2).** Contract tests run the official
   OpenAI SDKs (Node and Python) against `/api/v1` so compatibility is checked on every change.
3. ~~Model names~~ **Decided 2026-12-08: AiMagic aliases only, provider names never exposed (D2).**
4. **Infrastructure:** region move and paid instance (C, Phase 1).
5. **Order:** recommended order is C Phases 0, 2 and 3, the bug fixes A1, A2, A4, A6 and A7, then C
   Phase 4, then D, then the rest of C.
