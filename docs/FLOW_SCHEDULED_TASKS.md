# Flow scheduled task backend (local experimental integration)

Feature gate: `FLOW_SCHEDULED_TASKS_ENABLED=false` by default. While disabled all task routes return `404 TASKS_DISABLED`; indexes and workers are not started. No migrations or live service changes are required to review the code.

## Input and authorization

Authenticated account is resolved to its current Mongo user ID, not a client-provided ID. Support and staff mobile sessions are rejected; a v2 installation must still bind the current stable account. Device task creation and device endpoints require an active account-bound Flow installation, derived exclusively from the validated JWT. Device tasks are permanently bound to the creating installation; another installation of the same account can see its task/history but cannot claim or finish it. Responses expose only deviceBound and deviceAssignment metadata, not the internal raw ID.

Supported direct task phrases, with explicit daily, weekly weekday, or one-time time:

- Check my job application emails every evening at 8 PM
- Summarize today's India news every day at 08:00
- Remind me to review notes on 2026-12-25 at 09:30
- On my PC, open my project every evening at 8 PM

Only the first two run cloud reads. Gmail creation pins one verified private connection; the executor re-verifies account and bound connection before metadata-only Gmail reads. Public news is the fixed India-today scope. Device operations only display a reviewed reminder or unexecuted handoff draft, never automatically operate the desktop. High-impact/unsupported/ambiguous actions cannot be saved. IANA timezone is required. DST policy: shift gaps forward to first valid minute, choose earlier instance in repeated minutes, no duplicate recurrence. Missed schedules coalesce into one occurrence and skip intervening slots, preventing catch-up storms; no overlap within a task.

## API

All routes under `/v1/flow/tasks`; success envelope has `ok:true`; errors have `ok:false,code,error`.

- POST `/preview`: {instruction,timezone} -> {preview:{title,instruction,timezone,schedule,scope,nextRunAt,warnings}}. No external action.
- POST base: {instruction,timezone,confirmed:true,clientRequestId} -> {item}; checks task again and verifies/pins private connection when needed. Client ID must match on retry.
- GET base -> {items}. GET `/:id/runs` -> {items}. Excludes internally stored account, lease, connection, and idempotency fields.
- POST `/:id/pause`/resume -> {item}; POST `/:id/run-now` {clientRequestId} -> {run}; POST `/:id/runs/:runId/read` -> {ok}.
- POST `/device/heartbeat` {} -> {expiresAt,pending:[{taskId,runId}]}; 90s heartbeat.
- POST `/device/claim` {taskId,runId} -> {claim:null|{task,run,leaseToken,expiresAt}}. Exact reviewed run; 120s lease.
- POST `/device/finish` {taskId,runId,leaseToken,status,summary,error?}; stale or foreign lease fails closed. A reminder's success is acknowledgment, not execution. Device handoff must use `handed_off` and never `succeeded` for unexecuted instructions.

Task state: active, paused, completed. Run state: pending, queued, running, waiting_device, succeeded, failed, cancelled, unknown, handed_off.

## Recovery

Mongo task document contains at most one active occurrence and its durable queue outbox. CAS revision prevents overlap, deterministic SHA-256 run ID links precise occurrence, and attempt epoch/lease fences stale workers. Terminal receipt is upserted before CAS clears the outbox. Durable history is owner-scoped, and unread flags are targeted. Queue publishes deterministic run/epoch keys; failed and ambiguous Redis publications leave durable state. Queue failover reinitializes clients; periodic reconciliation republishes due/queued entries. A confirmed retryable safe read has max two attempts; a lost lease may retry safe read once, but never device work. Thrown/uncertain outcomes are marked unknown. No write execution scope.

Reads/list responses are bounded (200 tasks, 100 latest runs). History is persisted; there is no automatic deletion in this experimental version. Device reminders expire after 24 hours waiting. No autonomous device execution or real production datastore or external service actions were exercised by local tests.

### Delete a schedule

- `POST /v1/flow/tasks/:id/delete` with `{"confirmed":true}` permanently removes future scheduling for the authenticated owner. It is idempotent and does not erase past results.
- `GET /v1/flow/tasks` excludes deleted schedules. `GET /v1/flow/tasks?includeDeleted=1` adds `deletedItems` with archive entries; the existing owner-scoped `/:id/runs` history route works for both.
- Unclaimed waiting or queued runs are recorded as cancelled. An already-claimed exact cloud or device lease may finish, but cannot retry or schedule another run. A deleted schedule cannot resume or accept a new run. Old clients receive only non-deleted schedules.
