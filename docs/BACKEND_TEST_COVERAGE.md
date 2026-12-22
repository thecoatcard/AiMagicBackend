# Backend test coverage

## Deployment review · 14 December 2026

The release contains 156 files matching *.test.js under tests. On 14 December, 22 tests passed across gateway-capabilities.integration.test.js, liveWiringAndProfiles.test.js and openapi.test.js. They cover product discovery, Coatcard enrollment, Live profiles and public schema downloads. This focused run gives no full-suite coverage percentage.

See the [deployed API reference](../docs.md) and [remaining checks](../docs/REMAINING_WORK.md) for Render revision `4639a0e`.

## Historical record

The following findings, estimates and task states apply to the original review.

Baseline with local dotenv disabled: 931 passed and 24 pending. Integration tests under tests/integration build Fastify and replace external I/O. Separate persistence and failover suites require dedicated fixtures. No lint, typecheck or build scripts are defined.

## Registered operations

The table records whether a matching request appeared in full-server test logs. A request may stop at middleware. Standalone plugin tests may produce no request log. The Live socket upgrade is tested separately.

| Method | URL | Request observed |
|---|---|---|
| DELETE | `/v1/admin/alerts/throttles` | No match |
| DELETE | `/v1/admin/alerts/throttles/:key` | No match |
| DELETE | `/v1/admin/announcements/:id` | No match |
| DELETE | `/v1/admin/system/payment-qr` | No match |
| DELETE | `/v1/admin/tools/:id` | No match |
| DELETE | `/v1/admin/whitelist` | No match |
| DELETE | `/v1/ai/live/sessions/:sessionId` | Yes |
| DELETE | `/v1/logs` | No match |
| DELETE | `/v1/models/config/fallback/:name` | No match |
| DELETE | `/v1/queue/completed` | No match |
| DELETE | `/v1/queue/failed` | No match |
| DELETE | `/v1/tickets/:id` | No match |
| DELETE | `/v1/users/:email` | No match |
| GET | `/auth/me` | Yes |
| GET | `/health` | Yes |
| GET | `/health/deep` | Yes |
| GET | `/internal/metrics` | No match |
| GET | `/referrals/list` | No match |
| GET | `/referrals/me` | No match |
| GET | `/v1/admin/ai/keys/health` | No match |
| GET | `/v1/admin/ai/usage` | Yes |
| GET | `/v1/admin/alerts/thresholds` | No match |
| GET | `/v1/admin/alerts/throttles` | No match |
| GET | `/v1/admin/announcements` | No match |
| GET | `/v1/admin/audit-log` | No match |
| GET | `/v1/admin/health` | No match |
| GET | `/v1/admin/system` | No match |
| GET | `/v1/admin/system/emails` | No match |
| GET | `/v1/admin/system/plan-limits` | No match |
| GET | `/v1/admin/whitelist` | No match |
| GET | `/v1/ai/models` | Yes |
| GET | `/v1/ai/requests/:requestId` | Yes |
| GET | `/v1/ai/status` | Yes |
| GET | `/v1/ai/usage` | No match |
| GET | `/v1/ai/usage/events` | No match |
| GET | `/v1/analytics/errors/summary` | No match |
| GET | `/v1/analytics/time-series` | Yes |
| GET | `/v1/analytics/users` | No match |
| GET | `/v1/announcements` | No match |
| GET | `/v1/errors` | Yes |
| GET | `/v1/keys` | Yes |
| GET | `/v1/keys/:key/stats` | No match |
| GET | `/v1/keys/gateway` | Yes |
| GET | `/v1/keys/pool-stats` | No match |
| GET | `/v1/logs` | Yes |
| GET | `/v1/logs/export` | No match |
| GET | `/v1/metrics` | No match |
| GET | `/v1/models` | Yes |
| GET | `/v1/models/:name/stats` | No match |
| GET | `/v1/models/available` | Yes |
| GET | `/v1/models/config` | Yes |
| GET | `/v1/models/config/image` | No match |
| GET | `/v1/queue/batch/:batchId` | Yes |
| GET | `/v1/queue/status` | Yes |
| GET | `/v1/quota` | No match |
| GET | `/v1/system/payment-details` | No match |
| GET | `/v1/system/payment-qr` | No match |
| GET | `/v1/tickets` | No match |
| GET | `/v1/tickets/:id` | Yes |
| GET | `/v1/tickets/:id/screenshot` | Yes |
| GET | `/v1/tickets/stats` | Yes |
| GET | `/v1/tools` | Yes |
| GET | `/v1/tools/:id` | Yes |
| GET | `/v1/tools/:id/download` | No match |
| GET | `/v1/usage` | Yes |
| GET | `/v1/users` | Yes |
| GET | `/v1/users/:email` | Yes |
| GET | `/v1/users/me` | Yes |
| GET | `/v1/users/stats` | Yes |
| OPTIONS | `*` | Yes |
| PATCH | `/v1/admin/alerts/thresholds` | No match |
| PATCH | `/v1/admin/system` | No match |
| PATCH | `/v1/admin/system/emails` | No match |
| PATCH | `/v1/admin/system/payment` | No match |
| PATCH | `/v1/admin/system/plan-limits` | No match |
| PATCH | `/v1/admin/tools/:id` | No match |
| PATCH | `/v1/admin/tools/:id/toggle` | No match |
| PATCH | `/v1/keys/:key/disable` | No match |
| PATCH | `/v1/keys/:key/enable` | No match |
| PATCH | `/v1/models/:name` | No match |
| PATCH | `/v1/models/config` | No match |
| PATCH | `/v1/tickets/:id` | No match |
| PATCH | `/v1/users/:email/block` | No match |
| PATCH | `/v1/users/:email/limits` | No match |
| PATCH | `/v1/users/:email/plan` | No match |
| PATCH | `/v1/users/:email/role` | No match |
| PATCH | `/v1/users/:email/unblock` | No match |
| PATCH | `/v1/users/me/otp-settings` | No match |
| POST | `/auth/impersonation/exchange` | Yes |
| POST | `/auth/impersonation/revoke` | Yes |
| POST | `/auth/login` | Yes |
| POST | `/auth/logout` | Yes |
| POST | `/auth/v2/installations/logout` | Yes |
| POST | `/auth/v2/installations/refresh` | Yes |
| POST | `/auth/v2/installations/session` | Yes |
| POST | `/auth/v2/web/logout` | No match |
| POST | `/auth/v2/web/refresh` | No match |
| POST | `/auth/v2/web/session` | Yes |
| POST | `/auth/verify` | Yes |
| POST | `/referrals/gift` | No match |
| POST | `/v1/admin/alerts/daily-summary` | No match |
| POST | `/v1/admin/alerts/test` | No match |
| POST | `/v1/admin/announcements` | No match |
| POST | `/v1/admin/system/payment-qr` | No match |
| POST | `/v1/admin/tools` | No match |
| POST | `/v1/admin/whitelist` | No match |
| POST | `/v1/ai/embed` | Yes |
| POST | `/v1/ai/generate` | Yes |
| POST | `/v1/ai/live/sessions` | Yes |
| POST | `/v1/ai/stream` | Yes |
| POST | `/v1/debug/test-key` | Yes |
| POST | `/v1/debug/test-model` | No match |
| POST | `/v1/embeddings` | Yes |
| POST | `/v1/generate` | Yes |
| POST | `/v1/generate/batch` | Yes |
| POST | `/v1/generate/stream` | Yes |
| POST | `/v1/keys` | Yes |
| POST | `/v1/keys/:key/test` | Yes |
| POST | `/v1/keys/bulk-delete` | Yes |
| POST | `/v1/keys/bulk-disable` | No match |
| POST | `/v1/keys/bulk-enable` | Yes |
| POST | `/v1/keys/bulk-test` | Yes |
| POST | `/v1/keys/clear-cooldowns` | No match |
| POST | `/v1/keys/gateway/bulk-add` | Yes |
| POST | `/v1/keys/gateway/test` | Yes |
| POST | `/v1/models/config/fallback` | No match |
| POST | `/v1/models/config/fallback/:name/toggle` | No match |
| POST | `/v1/queue/jobs/:jobId/retry` | No match |
| POST | `/v1/queue/pause` | No match |
| POST | `/v1/queue/resume` | No match |
| POST | `/v1/queue/retry` | No match |
| POST | `/v1/tickets` | Yes |
| POST | `/v1/tickets/:id/messages` | No match |
| POST | `/v1/tickets/bulk-close` | No match |
| POST | `/v1/tickets/direct` | No match |
| POST | `/v1/users/:email/impersonate` | Yes |
| POST | `/v1/users/:email/impersonation-grant` | Yes |
| POST | `/v1/users/bulk` | No match |
| PUT | `/v1/models/config/image` | No match |

## Executed suites

| Test file | Passed |
|---|---:|
| `tests/auth/middleware.test.js` | 14 |
| `tests/auth/otp.test.js` | 12 |
| `tests/auth/roles.test.js` | 11 |
| `tests/auth/session.test.js` | 11 |
| `tests/auth/v2Session.test.js` | 4 |
| `tests/bootstrap.test.js` | 1 |
| `tests/config/config.test.js` | 11 |
| `tests/config/gatewayHttpEnabled.test.js` | 6 |
| `tests/config/gatewayLiveEnabled.test.js` | 7 |
| `tests/config/plans.test.js` | 7 |
| `tests/credentials/backfillQuarantinedCredentials.test.js` | 3 |
| `tests/credentials/envelope.test.js` | 5 |
| `tests/credentials/environmentKeyProvider.test.js` | 3 |
| `tests/credentials/legacyEncryptedPool.test.js` | 18 |
| `tests/credentials/legacyMigrationPreflight.test.js` | 5 |
| `tests/credentials/seedGatewayCredentials.test.js` | 3 |
| `tests/credentials/stageLegacyCredentials.test.js` | 5 |
| `tests/credentials/verifyLegacyRedisInventory.test.js` | 8 |
| `tests/db/admissions.test.js` | 29 |
| `tests/db/apiKeys.test.js` | 3 |
| `tests/db/auditLog.test.js` | 4 |
| `tests/db/batches.test.js` | 5 |
| `tests/db/client.test.js` | 1 |
| `tests/db/config.test.js` | 3 |
| `tests/db/credentialSelection.test.js` | 3 |
| `tests/db/credentials.test.js` | 16 |
| `tests/db/gatewayQuotaJournal.test.js` | 5 |
| `tests/db/gatewayRequestStatus.test.js` | 2 |
| `tests/db/gatewayUsageEvents.test.js` | 13 |
| `tests/db/gridfs.test.js` | 4 |
| `tests/db/logger.test.js` | 2 |
| `tests/db/providerAttempts.test.js` | 15 |
| `tests/db/tickets.test.js` | 6 |
| `tests/db/tools.test.js` | 8 |
| `tests/db/userConcurrency.mongo.test.js` | 3 |
| `tests/db/users.test.js` | 21 |
| `tests/db/whitelist.test.js` | 8 |
| `tests/gateway/adminTextModel.test.js` | 6 |
| `tests/gateway/approvedPolicy.test.js` | 36 |
| `tests/gateway/capabilityPolicy.test.js` | 14 |
| `tests/gateway/executeGatewayRequest.test.js` | 29 |
| `tests/gateway/gatewayExecution.persistence.test.js` | 6 |
| `tests/gateway/gatewayReconciliationWorker.test.js` | 4 |
| `tests/gateway/gatewayUsageReads.test.js` | 6 |
| `tests/gateway/gatewayWiring.test.js` | 13 |
| `tests/gateway/geminiEmbedAdapter.test.js` | 21 |
| `tests/gateway/geminiStreamAdapter.test.js` | 17 |
| `tests/gateway/geminiTextAdapter.test.js` | 24 |
| `tests/gateway/keyHealthSweep.test.js` | 3 |
| `tests/gateway/live/geminiLiveUpstream.test.js` | 3 |
| `tests/gateway/live/liveDurability.test.js` | 8 |
| `tests/gateway/live/liveFrames.test.js` | 11 |
| `tests/gateway/live/liveSession.test.js` | 25 |
| `tests/gateway/live/liveTicketStore.test.js` | 7 |
| `tests/gateway/live/liveWiringAndProfiles.test.js` | 5 |
| `tests/gateway/purgeExpiredGatewayRecords.test.js` | 2 |
| `tests/gateway/reconcileGatewayRequest.test.js` | 29 |
| `tests/gateway/textModelSelection.test.js` | 3 |
| `tests/integration/admin.integration.test.js` | 34 |
| `tests/integration/auth.integration.test.js` | 11 |
| `tests/integration/errors.integration.test.js` | 8 |
| `tests/integration/gateway-capabilities.integration.test.js` | 7 |
| `tests/integration/gateway-e2e-smoke.integration.test.js` | 4 |
| `tests/integration/gateway-embed.integration.test.js` | 15 |
| `tests/integration/gateway-generate.integration.test.js` | 19 |
| `tests/integration/gateway-live.integration.test.js` | 16 |
| `tests/integration/gateway-status.integration.test.js` | 6 |
| `tests/integration/gateway-stream.integration.test.js` | 17 |
| `tests/integration/generate.integration.test.js` | 12 |
| `tests/integration/health.integration.test.js` | 2 |
| `tests/integration/legacy-gateway-compatibility.integration.test.js` | 13 |
| `tests/integration/native-auth-and-admin-usage.integration.test.js` | 2 |
| `tests/integration/protected.integration.test.js` | 12 |
| `tests/integration/ratelimit.integration.test.js` | 3 |
| `tests/integration/stream-disconnect.integration.test.js` | 2 |
| `tests/integration/support-impersonation.integration.test.js` | 10 |
| `tests/integration/tickets.integration.test.js` | 4 |
| `tests/integration/tools.integration.test.js` | 3 |
| `tests/integration/users.integration.test.js` | 2 |
| `tests/integration/web-session.integration.test.js` | 2 |
| `tests/logging/requestSerializer.test.js` | 2 |
| `tests/metrics/index.test.js` | 6 |
| `tests/middleware/rateLimiter.test.js` | 10 |
| `tests/middleware/systemChecks.test.js` | 7 |
| `tests/queue/index.test.js` | 3 |
| `tests/queue/worker.test.js` | 3 |
| `tests/redis/client.test.js` | 4 |
| `tests/redis/gatewayQuotaFailover.redis.test.js` | 4 |
| `tests/redis/gatewayQuotaRecovery.redis.test.js` | 7 |
| `tests/redis/gatewayReservation.redis.test.js` | 3 |
| `tests/redis/gatewayReservation.test.js` | 7 |
| `tests/redis/keyPool.test.js` | 21 |
| `tests/redis/modelConfig.test.js` | 9 |
| `tests/redis/modelHealth.test.js` | 14 |
| `tests/redis/sync.test.js` | 4 |
| `tests/redis/systemConfig.test.js` | 15 |
| `tests/routes/admin-tools-upload.test.js` | 2 |
| `tests/routes/analytics-export.test.js` | 1 |
| `tests/routes/gateway-key-import.test.js` | 7 |
| `tests/routes/gatewayKeyHealth.test.js` | 2 |
| `tests/routes/health.test.js` | 6 |
| `tests/routes/metrics.test.js` | 2 |
| `tests/routes/startupGate.test.js` | 2 |
| `tests/routes/streamCancellation.test.js` | 5 |
| `tests/services/alertThrottle.test.js` | 5 |
| `tests/services/dailySnapshot.test.js` | 6 |
| `tests/services/deadline.test.js` | 5 |
| `tests/services/email.test.js` | 4 |
| `tests/services/fileParsers.integration.test.js` | 1 |
| `tests/services/fileParsers.test.js` | 5 |
| `tests/services/gemini.test.js` | 15 |
| `tests/services/hivemind.test.js` | 11 |
| `tests/services/notifications.test.js` | 7 |
| `tests/services/orchestrator.test.js` | 17 |
| `tests/services/responseValidation.test.js` | 7 |

## Regression requirements and gaps

Use dedicated disposable loopback instances with GATEWAY_TEST_MONGO_URL, GATEWAY_TEST_REDIS_URL, GATEWAY_TEST_FAILOVER_REDIS_URL and LEGACY_INVENTORY_TEST_REDIS_URL. Set DOTENV_CONFIG_PATH=NUL when running the automated suite on Windows. The fixture suites write and clear keys.

Keep coverage for concurrent admission, usage-event ordering, account renewal, quota rejection, file cleanup, snapshot retry, lease recovery and ambiguous queue submission. Production-size loads, prolonged real audio/video traffic, restart during cross-store writes, disaster recovery and inbox delivery remain outside the verified coverage.

## Gemini routing and Dictation regression requirements, 2026-12-02

The historical baseline above predates the in-progress owner model-routing feature. Its test counts are not evidence for this feature until the affected suites are rerun.

| Area | Existing evidence | Required added or rerun evidence |
|---|---|---|
| Gemini catalog discovery | No route-level coverage for a server-side provider catalog. | Stub the provider list response. Verify metadata sanitization, capability classification, TTL/cache behavior, unavailable-provider error handling, and that no credential or upstream URL appears in a response or log fixture. |
| Imported catalog and assignments | Existing `modelConfig` tests cover global fallback and image model settings only. | Verify Redis and Mongo reload persistence, duplicate imports, model removal policy, unknown model rejection, and fail-closed validation for product, operation, and task kind. |
| Owner authorization | Existing model configuration routes are owner-protected. | Assert all new routing endpoints reject ordinary authenticated users and admins without owner permission. |
| HTTP dispatch | Existing gateway adapter and policy suites exercise aliases and defaults. | Assert one operation's selected provider model reaches only that operation, default selection remains backward compatible, and clients still receive aliases rather than provider model IDs. |
| Live dispatch | `liveWiringAndProfiles`, `liveTicketStore`, and `geminiLiveUpstream` cover mocked setup and relay paths. | Assert provider model selection is snapshotted in the admission handle, survives ticket/socket creation, and does not change after a routing update. |
| Dictation protocol | Focused mocked Live tests cover interim/final transcript normalization and PCM framing. | Run an isolated synthetic PCM end-to-end flow through actual backend wiring. If authorized and available, run one real Live setup with a configured credential and record only model/result class. |

The current audit does not treat a successful mocked Live relay as proof of an end-user Dictation session. A production-style check still needs a valid provider account, Live API entitlement, network access, and a known-good 16 kHz PCM input source.

Follow-up results supersede the pending checks above. The full backend suite passed 1,003 tests across 117 files with disposable MongoDB and two Redis instances. The two additional opt-in speech cases passed separately against the real provider using each client's push-to-talk implementation and a synthetic 16 kHz phrase. All 248 frontend tests passed. Additional checks covered concurrent MongoDB routing updates, reload, reset and a real Gemini Decision 1 recommendation. These checks did not exercise OS microphone capture or paste.
