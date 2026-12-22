# Backend bug tracker

## Deployment review · 14 December 2026

Use the table as an audit log. Verified refers to the original review. For new regressions, check refresh replay inside and outside 30 seconds, mismatched installation logout, and unavailable Coatcard enrollment before creating an installation.

See the [deployed API reference](../docs.md) and [remaining checks](../docs/REMAINING_WORK.md) for Render revision `4639a0e`.

## Historical record

The following findings, estimates and task states apply to the original review.

| ID | Severity | Module | Observed behavior and root cause | Expected behavior and verification | Status |
|---|---|---|---|---|---|
| AUD-01 | High | src/index.js bootstrap | Trace a failed mandatory database index operation. The catch logs and continues to markReady. | Abort bootstrap and keep the startup gate closed. Test a rejected mandatory operation. | Verified |
| AUD-02 | Medium | src/db/client.js getDb | Reject createIndexes after connect. A retry opens another Mongo client while the prior one stays open. | Close the failed client and allow retry. Inject index failure and assert close. | Verified |
| AUD-03 | High | docker-compose.yml | Inspect published storage ports and the Grafana administrator setting. Default deployment exposes unauthenticated datastores and uses a fixed dashboard password. | Restrict local exposure and require operator-provided credentials. Validate rendered Compose. | Verified |
| AUD-04 | High | package-lock.json and src/services/fileParsers.js | npm audit --omit=dev reports six high and three moderate affected packages, including the parser for uploaded spreadsheets. | Upgrade patched dependencies, preserve file support, rerun audit and compatibility tests. | Verified |
| AUD-05 | High | src/routes/batch.js and src/routes/queue.js | Batch submission returns a status URL under owner-only middleware. Individual enqueues also precede the tracking write. | Keep control endpoints owner-only and track work before publishing. Exercise the normal caller workflow. | Verified |
| AUD-06 | Medium | src/queue/worker.js and src/queue/index.js | Worker uses an obsolete BullMQ backoff setting and shared connections outlive close. | Verify the supported retry callback and connection cleanup. | Verified |
| AUD-07 | Medium | prometheus.yml | The scrape target requires an owner session but Prometheus sends no credentials. | Provide authenticated scrape access with no administrative privileges. Test access scope. | Verified |
| AUD-08 | High | src/db/users.js giftPremium | Gift debit ignores available balance at write time and receiver update overwrites account status. | Guard the debit atomically and preserve existing account status. Check with real MongoDB. | Verified |
| AUD-09 | Medium | src/db/users.js getOrCreateUser and checkAndRewardReferrer | First-login races can count the same referral twice. Legacy login resets gifts and simultaneous milestone checks can grant a reward twice. | Guard writes with account creation and milestone predicates. Test parallel calls with a disposable database. | Verified |
| AUD-10 | High | src/db/users.js revertExpiredPremiums | Bulk downgrade filters only by previously read email, so a concurrent renewal can be lost. | Recheck expiry at write time and invalidate only downgraded accounts. | Verified |
| AUD-11 | Medium | tests/gateway | The real-fixture suite leaves eligible credentials across cases and retention expectations include a request with an open attempt. | Isolate fixtures and explicitly verify retention of open attempts. | Verified |
| AUD-12 | High | src/auth/middleware and db/users | A missing account could retain a legacy session. Public user projections included reusable OTP fields. | Reject missing accounts, report storage errors and exclude sensitive fields. Auth, user and Mongo projection tests. | Verified |
| AUD-13 | High | src/gateway/executeGatewayRequest persistOutcome | Parallel completion and usage writes could leave a terminal attempt without its immutable event. | Persist usage evidence first. Fault-injection and reconciliation tests for both partial states. | Verified |
| AUD-14 | High | src/routes/admin/tools, admin/system, routes/tickets and db/tools | A duplicate upload lost its cleanup ID. Streams could truncate. Replacement or deletion could remove a referenced file before the metadata commit. | Use stream pipelines, reject truncation, retain files on ambiguous writes, commit metadata before deleting prior blobs. Upload, GridFS, download and DB tests. | Verified |
| AUD-15 | Medium | src/middleware/rateLimiter | Daily rejection still consumed minute quota. Background usage writes could reject without a handler. | Restore the minute counter after daily rejection and handle usage write errors. Rate-limiter tests. | Verified |
| AUD-16 | Medium | src/services/email and notifications | Missing mail credentials silently reported OTP delivery success. Requests had no deadline and optional config failures could escape callers. | Fail mandatory delivery, bound fetch and handle optional notification failures. Email and alert tests. | Verified |
| AUD-17 | High | src/services/dailySnapshot runDailyRotation | An unavailable leader lock permitted rotation. Retry could delete frozen counters before durable snapshot creation. | Require leadership, retain frozen counters and record durable rotation progress. Test lock failure, retry and completed dates. | Verified |
| AUD-18 | Medium | src/redis/client and redis/sync | A single Redis instance could permanently disconnect after retry exhaustion. Warmup could report success before writes finished. | Keep retrying until replaced and wait for writers before closing. Redis failover and sync tests. | Verified |
| AUD-19 | Low | src/routes/analytics and index.js | CSV fields with quotes or line breaks were malformed. Daily summary used the wrong date and hydration logged an undefined date. | Escape CSV, derive date from aggregation window, log hydration counts. Verify CSV regression and inspect date computation. | Verified |
| AUD-20 | High | src/db/whitelist and routes/auth | Failure to obtain a database connection treated the registration whitelist as open. | Distinguish an empty allowlist from an unavailable policy store. Whitelist failure test and sign-in suites. | Verified |
| OPS-01 | High | Configured Gemini credentials | Sixteen environment entries returned HTTP 401. An initial lifecycle-state query did not check quarantine. | Read-only checks confirmed all sixteen were already quarantined, with zero in the primary legacy active list. Keep stale environment entries out of future bootstrap configurations. | Verified |

## Gemini routing and Dictation follow-up, 2026-12-02

| ID | Severity | Module | Observed behavior and root cause | Expected behavior and verification | Status |
|---|---|---|---|---|---|
| AIML-01 | Medium | `src/routes/models.js`, `src/redis/modelConfig.js`, gateway profile wiring | The owner can manage a global HTTP fallback chain, but cannot import a provider catalog or select a model for an individual product/operation. Static profile mappings decide all gateway traffic. | Owner-only catalog import and per-operation assignments, persisted through Redis and Mongo. Reject unknown, unimported, incompatible, or non-existent product/operation assignments. Test authorization, validation, persistence, and isolation between operations. | In progress |
| AIML-02 | High | `src/gateway/gatewayLiveWiring.js`, Live ticket admission | This is a forward-compatibility risk, not a reproduced current failure: upstream creation re-reads the profile after ticket admission. A mutable routing source could change a ticket's provider model mid-session setup. | Resolve the provider model at Live admission and store it in the durable handle used by the socket relay. Test that an assignment change after ticket issuance does not change the ticket's model. | Open implementation constraint |
| AIML-03 | Investigation | `src/gateway/live/geminiLiveUpstream.js` and Flow/Dictation clients | The reported Dictation failure has not been reproduced in the backend protocol tests. The server maps both interim and final upstream input transcription fields and sends the expected 16 kHz PCM protocol frames. Real provider acceptance, quota, network path, and microphone capture remain unverified. | Run a non-destructive configured-credential Live setup and a synthetic PCM end-to-end check. Record only status/error class, never key material or raw audio. | In progress |

## December 2 follow-up disposition

| Issue | Outcome |
|---|---|
| AIML-01 | Verified. Owner-only catalog import, assignment, recommendation and reset are implemented. Concurrent assignments survived a fresh store instance on disposable MongoDB. |
| AIML-02 | Verified. A Live ticket retains its admitted provider model through socket connection. |
| AIML-03 | The reported device failure was not reproduced. Two real synthetic speech tests returned the expected final transcript. Physical microphone capture, device permissions and OS paste remain unverified. |
