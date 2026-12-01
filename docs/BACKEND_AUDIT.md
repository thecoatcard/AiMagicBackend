# Backend audit

Fastify registers public health and authentication routes, authenticated user routes, and nested admin and owner routes. MongoDB stores durable state and GridFS objects. Redis handles session state, limits, configuration and credential rotation. BullMQ dispatches queued work. Gemini handles generation, embeddings, streams and live sessions. Email delivery uses the frontend service.

## Method and scope

Inventory below is derived from source declarations. A listed module is not proof of runtime coverage. Verification results and outstanding risks are recorded separately.

## Route and module inventory

- `src/auth/middleware.js` authenticate
- `src/auth/otp.js` createOtpValue, persistOtp, generateOtp, verifyOtp
- `src/auth/roles.js` requireAdmin, requireOwner, requireRole
- `src/auth/session.js` createSession, validateSession, invalidateSession
- `src/auth/supportImpersonation.js` isAccountSessionActive, isSupportSessionActive, revokeSupportSession, createSupportGrant, exchangeSupportGrant
- `src/auth/v2Session.js` ACCESS_TTL_SECONDS, REFRESH_TTL_SECONDS, createInstallationSession, rotateInstallationSession, validateInstallationAccessToken
- `src/bootstrap.js` initializePersistence
- `src/config/plans.js` PLANS, ASSIGNABLE_PLANS, getDailyLimit
- `src/config.js` config
- `src/credentials/backfillQuarantinedCredentials.js` backfillQuarantinedCredentials
- `src/credentials/credentialFailure.js` CREDENTIALS_UNAVAILABLE_CODE, CREDENTIALS_UNAVAILABLE_MESSAGE, isCredentialError, settleCredentialError
- `src/credentials/envelope.js` credentialFingerprint, createCredentialRecord, decryptCredentialMaterial, rewrapCredentialDataKey, createTestKeyProvider
- `src/credentials/environmentKeyProvider.js` createEnvironmentKeyProvider, createEnvironmentKeyRing
- `src/credentials/keyProvider.js` getCredentialKeyProvider
- `src/credentials/legacyMigrationPreflight.js` isValidLegacyCredentialRow, preflightLegacyCredentials
- `src/credentials/legacyProviderKey.js` isLegacyCredentialId, resolveLegacyProviderKey
- `src/credentials/seedGatewayCredentials.js` GATEWAY_PRODUCTS, seedGatewayCredentials
- `src/credentials/stageLegacyCredentials.js` stageLegacyCredentials
- `src/credentials/verifyLegacyRedisInventory.js` verifyLegacyRedisInventory
- `src/db/admissions.js` ADMISSION_STATES, canonicalPayloadHash, createOrGetAdmission, confirmAdmissionReservation, claimAdmissionDispatch, transitionAdmission, listGatewayReconciliationCandidates, ensureAdmissionIndexes
- `src/db/announcements.js` createAnnouncement, listAnnouncementsForUser, listAllAnnouncements, deleteAnnouncement
- `src/db/apiKeys.js` upsertApiKey, removeApiKey, getApiKey, recordKeyTest, incrementApiKeyStats, getAllApiKeys
- `src/db/auditLog.js` ensureAuditLogIndexes, writeAuditLog, recordAuditLog, listAuditLog
- `src/db/batches.js` createBatch, getBatch
- `src/db/client.js` getDb, closeDb
- `src/db/config.js` savePersistentConfig, getPersistentConfig
- `src/db/credentials.js` createEncryptedCredential, countActiveGatewayCredentials, getActiveCredentialMaterial, LEGACY_POOL_FILTER, getLegacyCredentialMaterial, acquireGatewayCredential, selectGatewayCredentialId, getGatewayCredentialLeaseRemainingMs, releaseGatewayCredential, disableCredential, quarantineCredential, listActiveGatewayCredentialIds, cooldownCredential, getGatewayKeyHealthCounts, rotateCredentialWrappingKeys, ensureCredentialIndexes
- `src/db/gatewayLiveSessions.js` createLiveSessionRecord, appendLiveCheckpoint, getLiveSessionRecord, finishLiveSessionRecord, ensureLiveSessionIndexes
- `src/db/gatewayQuotaJournal.js` recordQuotaReservation, discardQuotaReservation, releaseQuotaReservation, listActiveQuotaReservations, gatewayQuotaJournal
- `src/db/gatewayRequestStatus.js` getGatewayRequestStatus
- `src/db/gatewayUsageEvents.js` normalizeGatewayUsage, gatewayUsageScope, appendGatewayUsageEvent, ensureGatewayUsageEventIndexes
- `src/db/gatewayUsageReads.js` InvalidGatewayUsageQuery, listGatewayUsageEvents, summarizeGatewayUsage
- `src/db/gridfs.js` getToolsBucket, uploadGridFSPart, deleteGridFSFile
- `src/db/installations.js` createInstallation, getActiveInstallation, revokeInstallation, ensureInstallationIndexes
- `src/db/logger.js` logRequest, logError
- `src/db/providerAttempts.js` PROVIDER_ATTEMPT_STATES, beginProviderAttempt, finishProviderAttempt, ensureProviderAttemptIndexes
- `src/db/refreshTokens.js` hashRefreshToken, issueRefreshToken, rotateRefreshToken, revokeRefreshFamily, revokeRefreshToken, ensureRefreshTokenIndexes
- `src/db/retentionIndexes.js` ensureRetentionIndexes
- `src/db/tickets.js` ensureTicketIndexes, ensureTicketTextIndex, createTicket, createDirectChat, getTicketById, listTickets, updateTicket, appendMessage, deleteTicket, getTicketStats, bulkCloseTickets
- `src/db/tools.js` ensureToolsIndexes, createTool, getTool, listTools, updateTool, toggleToolActive, deleteTool, incrementDownloadCount
- `src/db/users.js` getOrCreateUser, getUser, getPublicUser, listUsers, setUserRole, setUserStatus, setUserLimits, setAllowPreviousOtp, updatePreviousOtp, setUserPlan, checkAndRewardReferrer, giftPremium, revertExpiredPremiums, incrementUserUsage, decrementUserUsage, deleteUser, getUserByReferralCode, getReferrals, ensureOwner, listUsersFiltered, getUserStats, bulkUpdateUsers, ensureUserIndexes
- `src/db/whitelist.js` ensureWhitelistIndexes, isEmailAllowed, listWhitelist, addWhitelistRule, removeWhitelistRule
- `src/gateway/adminTextModel.js` resolveAdminTextModels, resolveAdminTextModel
- `src/gateway/capabilityPolicy.js` GATEWAY_POLICY_VERSION, GATEWAY_CAPABILITY_PROFILES, assertValidGatewayProfiles, authorizeGatewayCapability
- `src/gateway/executeGatewayRequest.js` flushGatewayReleases, executeGatewayRequest
- `src/gateway/executionIndexes.js` ensureGatewayExecutionIndexes
- `src/gateway/gatewayLiveWiring.js` createGatewayLiveWiring
- `src/gateway/gatewayReconciliationWorker.js` runGatewayReconciliationPage, startGatewayReconciliation
- `src/gateway/gatewayWiring.js` estimateTokens, createGatewayWiring
- `src/gateway/geminiEmbedAdapter.js` createGeminiEmbedDispatch
- `src/gateway/geminiRequestOptions.js` isMappedTool, buildProviderOptions
- `src/gateway/geminiStreamAdapter.js` createGeminiStreamDispatch
- `src/gateway/geminiTextAdapter.js` createGeminiTextDispatch
- `src/gateway/keyHealthSweep.js` sweepGatewayKeyHealth, startGatewayKeyHealthSweep
- `src/gateway/live/geminiLiveUpstream.js` GEMINI_LIVE_URL, mapProviderMessage, createGeminiLiveUpstream
- `src/gateway/live/liveAuth.js` isInstallationAuthorized, validateLiveAccessToken, accessTokenExpiryMs
- `src/gateway/live/liveConstants.js` LIVE_SUBPROTOCOL, LIVE_TICKET_PREFIX, LIVE_CONNECT_PATH, LIVE_HARD_MAX_PAYLOAD_BYTES, LIVE_CLOSE, LIVE_ERRORS, AUDIO_IN_BYTES_PER_MS, AUDIO_OUT_BYTES_PER_MS, normalizeLiveLimits, PLACEHOLDER_LIVE_LIMITS
- `src/gateway/live/liveDurability.js` createLiveDurability
- `src/gateway/live/liveFrames.js` parseClientControlFrame, toClientFrame, providerUsageFrom, buildUsage
- `src/gateway/live/liveRelay.js` attachLiveRelay
- `src/gateway/live/liveSession.js` runLiveSession
- `src/gateway/live/liveTicketStore.js` hashLiveTicket, createMemoryTicketBackend, createRedisTicketBackend, createLiveTicketStore
- `src/gateway/live/liveUpstream.js` assertUpstreamLive
- `src/gateway/liveProfiles.js` LIVE_CAPABILITY_PROFILES, mergeLiveProfiles
- `src/gateway/providerErrors.js` PROVIDER_ERROR_CLASS, classifyProviderError, readErrorBody, isConnectPhaseError
- `src/gateway/purgeExpiredGatewayRecords.js` RETENTION_DAYS, purgeExpiredGatewayRecords
- `src/gateway/reconcileGatewayRequest.js` reconcileGatewayRequest
- `src/gateway/requestContract.js` GENERATE_INPUT_FIELDS, CONTRACT_CAPS, IMAGE_MIME_TYPES, FILE_MIME_TYPES, decodedBase64Bytes, parseGenerateInput
- `src/gateway/sseStream.js` createSseStream
- `src/gateway/textModelSelection.js` REJECTED_MODEL_TTL_MS, REJECTED_MODEL_MAX, modelAcceptsInstructionsAndTools, rememberRejectedModel, isRecentlyRejectedModel, clearRejectedModels, selectTextModels
- `src/index.js` Runtime initialization
- `src/logging/requestSerializer.js` serializeRequestForLog
- `src/metrics/index.js` registry, requestsTotal, requestDuration, retriesTotal, keyCooldownsTotal, activeKeysGauge, cooldownKeysGauge, model503Total, modelTimeoutsTotal, queueSizeGauge, workerActiveGauge, queueWaitDuration, batchCompletionDuration, hivemindEmbeddingsTotal, getMetricSummary
- `src/middleware/rateLimiter.js` checkUserRateLimit, checkBatchRateLimit, getDailyUsage, invalidateUserLimitsCache, refundQuota
- `src/middleware/readiness.js` markReady, isReady, createReadinessGate
- `src/middleware/systemChecks.js` checkMaintenanceMode, checkGenerationEnabled
- `src/queue/index.js` QUEUE_NAME, getQueue, closeQueue
- `src/queue/worker.js` startWorker, stopWorker
- `src/redis/client.js` redisEvents, getRedis, getActiveRedisUrl, switchToNextRedis
- `src/redis/gatewayReservation.js` RESERVE_GATEWAY_QUOTA_LUA, FINALIZE_GATEWAY_RESERVATION_LUA, reserveGatewayQuota, enableGatewayQuotaRecovery, finalizeGatewayReservation, getGatewayReservationRemainingMs
- `src/redis/keyPool.js` resolveRawKey, isPoolExhausted, getKey, returnKey, cooldownKey, disableKey, enableKey, addKey, removeKey, evictUnavailableKey, restoreExpiredKeys, listKeys, classifyKeyFailure, categorizeTestResult, clearAllCooldowns, getPoolStats, seedKeysFromEnv, syncApiKeysWithDb, recordKeySuccess, recordKeyFailure, getAllKeyStats
- `src/redis/keyPoolNames.js` KEY_POOL_ENCRYPTED, ACTIVE_LIST, COOLDOWN_ZSET, KEY_STATS_HASH, KEY_REVERSE_MAP
- `src/redis/modelConfig.js` DEFAULT_FALLBACK_MODELS, ALL_SUPPORTED_MODELS, DEFAULT_IMAGE_MODELS, getFallbackModels, getDisabledModels, getActiveFallbackModels, invalidateFallbackModelCache, getImageModels, getModelConfig, updateModelConfig, loadModelConfigFromDb, addFallbackModel, removeFallbackModel, toggleFallbackModelStatus
- `src/redis/modelHealth.js` recordSuccess, recordFailure, getModelStats, listAllModels, resetModelStats, getBestModel, invalidateBestModelCache
- `src/redis/sync.js` warmupRedis, syncAllBackups
- `src/redis/systemConfig.js` getSystemConfig, getAllSystemConfig, setSystemConfig, loadSystemConfigFromDb, isMaintenanceMode, isGenerationEnabled, isRegistrationEnabled, isHivemindRuntimeEnabled, getDefaultPerMin, getMaxSessionsUser, getMaxSessionsAdmin, getPlanDailyLimit, seedPlanLimitsToRedis, recordFailureRateTick, getFailureRateCount, bustAllUserCaches
- `src/routes/admin/alerts.js` GET /v1/admin/alerts/throttles, DELETE /v1/admin/alerts/throttles, DELETE /v1/admin/alerts/throttles/:key, GET /v1/admin/alerts/thresholds, PATCH /v1/admin/alerts/thresholds, POST /v1/admin/alerts/test, POST /v1/admin/alerts/daily-summary
- `src/routes/admin/announcements.js` POST /v1/admin/announcements, GET /v1/admin/announcements, DELETE /v1/admin/announcements/:id
- `src/routes/admin/audit.js` GET /v1/admin/audit-log
- `src/routes/admin/gatewayKeys.js` GET /v1/admin/ai/keys/health
- `src/routes/admin/gatewayUsage.js` GET /v1/admin/ai/usage
- `src/routes/admin/health.js` GET /v1/admin/health
- `src/routes/admin/system.js` GET /v1/admin/system, PATCH /v1/admin/system, GET /v1/admin/system/plan-limits, PATCH /v1/admin/system/plan-limits, GET /v1/admin/whitelist, POST /v1/admin/whitelist, DELETE /v1/admin/whitelist, PATCH /v1/admin/system/payment, POST /v1/admin/system/payment-qr, DELETE /v1/admin/system/payment-qr, GET /v1/admin/system/emails, PATCH /v1/admin/system/emails
- `src/routes/admin/tools.js` POST /v1/admin/tools, PATCH /v1/admin/tools/:id, PATCH /v1/admin/tools/:id/toggle, DELETE /v1/admin/tools/:id
- `src/routes/analytics.js` GET /v1/logs, GET /v1/errors, GET /v1/usage, GET /v1/analytics/time-series, GET /v1/analytics/users, GET /v1/analytics/errors/summary, DELETE /v1/logs, GET /v1/logs/export, GET /v1/quota
- `src/routes/announcements.js` GET /v1/announcements
- `src/routes/auth.js` POST /auth/v2/web/session, POST /auth/v2/web/refresh, POST /auth/v2/web/logout, POST /auth/v2/installations/session, POST /auth/v2/installations/refresh, POST /auth/v2/installations/logout, POST /auth/impersonation/exchange, POST /auth/impersonation/revoke, POST /auth/login, POST /auth/verify, POST /auth/logout, GET /auth/me
- `src/routes/batch.js` POST /v1/generate/batch
- `src/routes/debug.js` POST /v1/debug/test-key, POST /v1/debug/test-model
- `src/routes/gatewayCapabilities.js` GET /v1/ai/models, GET /v1/ai/status
- `src/routes/gatewayInference.js` gatewayInferenceRoutes
- `src/routes/gatewayLive.js` POST /v1/ai/live/sessions, DELETE /v1/ai/live/sessions/:sessionId
- `src/routes/gatewayStatus.js` GET /v1/ai/requests/:requestId
- `src/routes/gatewayUsage.js` GET /v1/ai/usage, GET /v1/ai/usage/events
- `src/routes/generate.js` POST /v1/generate, POST /v1/embeddings
- `src/routes/health.js` GET /health, GET /health/deep
- `src/routes/keys.js` POST /v1/keys/bulk-delete, POST /v1/keys/bulk-test, POST /v1/keys/gateway/bulk-add, GET /v1/keys/gateway, POST /v1/keys/gateway/test, POST /v1/keys/:key/test, GET /v1/keys, POST /v1/keys, PATCH /v1/keys/:key/enable, PATCH /v1/keys/:key/disable, POST /v1/keys/bulk-enable, POST /v1/keys/bulk-disable, POST /v1/keys/clear-cooldowns, GET /v1/keys/pool-stats, GET /v1/keys/:key/stats
- `src/routes/metrics.js` GET /v1/metrics, GET /internal/metrics
- `src/routes/models.js` GET /v1/models/available, GET /v1/models, GET /v1/models/:name/stats, PATCH /v1/models/:name, GET /v1/models/config, PATCH /v1/models/config, POST /v1/models/config/fallback, DELETE /v1/models/config/fallback/:name, POST /v1/models/config/fallback/:name/toggle, GET /v1/models/config/image, PUT /v1/models/config/image
- `src/routes/queue.js` GET /v1/queue/status, POST /v1/queue/retry, POST /v1/queue/pause, POST /v1/queue/resume, DELETE /v1/queue/failed, DELETE /v1/queue/completed, POST /v1/queue/jobs/:jobId/retry, GET /v1/queue/batch/:batchId
- `src/routes/referrals.js` GET /referrals/me, POST /referrals/gift, GET /referrals/list
- `src/routes/stream.js` POST /v1/generate/stream
- `src/routes/streamCancellation.js` watchStreamDisconnect, waitForStreamDrain
- `src/routes/system.js` GET /v1/system/payment-details, GET /v1/system/payment-qr
- `src/routes/tickets.js` POST /v1/tickets, POST /v1/tickets/direct, GET /v1/tickets/:id/screenshot, GET /v1/tickets/stats, POST /v1/tickets/bulk-close, GET /v1/tickets, GET /v1/tickets/:id, POST /v1/tickets/:id/messages, PATCH /v1/tickets/:id, DELETE /v1/tickets/:id
- `src/routes/tools.js` GET /v1/tools, GET /v1/tools/:id, GET /v1/tools/:id/download
- `src/routes/users.js` GET /v1/users/me, PATCH /v1/users/me/otp-settings, GET /v1/users, GET /v1/users/stats, POST /v1/users/bulk, GET /v1/users/:email, POST /v1/users/:email/impersonate, POST /v1/users/:email/impersonation-grant, PATCH /v1/users/:email/block, PATCH /v1/users/:email/unblock, PATCH /v1/users/:email/limits, PATCH /v1/users/:email/role, PATCH /v1/users/:email/plan, DELETE /v1/users/:email
- `src/server.js` buildServer
- `src/services/alertThrottle.js` shouldSendAlert, clearAlertThrottle
- `src/services/dailySnapshot.js` getYesterdayBoundsIST, saveSnapshotToMongo, clearVolatileRedisData, runDailyRotation, hydrateFromMongoIfNeeded, getSnapshot, listSnapshots
- `src/services/email.js` sendEmail
- `src/services/fileParsers.js` parseFileToContent
- `src/services/gemini.js` generateContent, streamGenerateContent, embedContent, batchEmbedContents, generateImage, buildRequestBody
- `src/services/hivemind.js` isHivemindEnabled, storeContext, retrieveContext, buildContextPrefix, shutdownHivemind
- `src/services/notifications.js` notifyNewDeviceLogin, notifySessionInvalidated, notifyAccountBlocked, notifyAccountUnblocked, notifyPlanChanged, notifyTicketCreated, notifyTicketReply, notifyTicketClosed, notifyQuotaWarning, notifyAdminNewTicket, notifyAdminNoKeys, notifyAdminHighFailureRate, notifyAdminQueueBacklog, notifyAdminWorkerFailure, notifyAdminKeyDisabled, notifyAdminKeyHighRateLimit, notifyAdminKeyPoolLow, notifyAdminDailySummary
- `src/services/orchestrator.js` maskKey, runGenerate, runEmbed, runImageGeneration

## Initial findings

Mandatory Mongo bootstrap failures can fall through to readiness. Index creation failure can leak a Mongo client. The shipped Compose configuration publishes unauthenticated storage and hardcodes a dashboard password. The locked dependencies have nine npm audit findings. See BUG_TRACKER.md for disposition.

## Verification limits

Fastify injection tests use dependency mocks. Load capacity, external email delivery, provider behavior and durable failover require separate evidence.

## Execution paths reviewed

| Feature group | Execution path and verification |
|---|---|
| Identity and access | Registration policy and OTP delivery, Redis session checks, MongoDB user and installation records, refresh and support impersonation. Verified logout, role checks and missing-user handling. |
| Legacy inference | User quota, parser, model and credential selection, Gemini transport, retry, logging and usage. Real spreadsheet round-trip and real provider stream verified. |
| Gateway HTTP | Capability check, admission deduplication, quota reservation, Mongo credential lease, provider adapter, final usage event and reconciliation. Verified concurrent real-store operations and live provider responses. |
| Gateway Live | Ticket issuance, authenticated WebSocket upgrade, bounded relay, durable checkpoints and revocation. Fake relay tests supplemented by two real provider setup acknowledgments. |
| Batch and queue | Admission, Mongo ownership record, BullMQ submission, retry and caller status. Controls remain owner-only. Includes ambiguous submission and real Redis retry checks. |
| Accounts and content | Profiles, subscriptions, referrals, tickets and messages, GridFS uploads, tools, announcements, logs and usage. Real Mongo checks cover concurrent gifts, milestones, redacted profiles and expiry. |
| Operations and deployment | Redis failover and warmup, backup sync, model and key health, alarms, credential maintenance, retention and daily rotation. Container startup, monitoring configuration and graceful shutdown checked. |

Second-pass defects included split gateway writes, status URL scope, missing-account authorization, queue connection lifecycle and cleanup of referenced files. Final disposition is in BUG_TRACKER.md. Operational scripts were statically checked. Destructive maintenance commands were excluded from execution on existing data.
