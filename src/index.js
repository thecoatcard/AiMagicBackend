import { config } from './config.js';
import { buildServer } from './server.js';
import { getDb, closeDb, ensureTelemetryIndexes } from './db/client.js';
import { ensureUserIndexes, ensureOwner, ensurePremiumExpiryIndex } from './db/users.js';
import { ensureTicketIndexes, ensureTicketTextIndex } from './db/tickets.js';
import { ensureTicketAttachmentIndexes, startTicketAttachmentCleanup } from './db/ticketAttachments.js';
import { ensureToolsIndexes } from './db/tools.js';
import { ensureBatchIndexes } from './db/batches.js';
import { ensureBatchQueueIntentIndexes } from './db/batchQueueIntent.js';
import { flowScheduledStore } from './routes/flowScheduledTasks.js';
import { startFlowScheduledWorker } from './queue/flowScheduledWorker.js';
import { startBatchQueueRecovery } from './queue/batchQueueRecovery.js';
import { ensureLegacyUsageIndexes } from './db/legacyUsageReceipts.js';
import { startLegacyUsageRefundRecovery } from './queue/legacyUsageRefunds.js';
import { ensureWhitelistIndexes } from './db/whitelist.js';
import { ensureAuditLogIndexes } from './db/auditLog.js';
import { ensureDeveloperApiKeyIndexes, startDeveloperKeyArchival } from './db/developerApiKeys.js';
import { startKeyInvalidationSubscriber } from './developer/keyCache.js';
import { seedGatewayCredentials } from './credentials/seedGatewayCredentials.js';
import { startWorker, stopWorker } from './queue/worker.js';
import { startBatchRefundSettlement } from './queue/batchRefundSettlement.js';
import { getQueue, closeQueue } from './queue/index.js';
import { getRedis, getActiveRedisUrl } from './redis/client.js';
import { ensureSharedRedisPrimary } from './redis/primaryAuthority.js';
import { syncAllBackups } from './redis/sync.js';
import { sampleCredentialPoolCounts, gatewayPersistBacklogGauge, queueSizeGauge, workerActiveGauge } from './metrics/index.js';
import { notifyAdminQueueBacklog, notifyAdminScheduledDailySummary, notifyAdminHighFailureRate } from './services/notifications.js';
import { startFastPathRefresh } from './gateway/fast/fastPathFlag.js';
import { startApiKeyRingRefresh } from './gateway/fast/keyRing.js';
import { loadSystemConfigFromDb, seedPlanLimitsToRedis, getFailureRateCount, getSystemConfig } from './redis/systemConfig.js';
import { loadModelConfigFromDb } from './redis/modelConfig.js';
import { ACTIVE_LIST as KEY_ACTIVE_LIST } from './redis/keyPoolNames.js';
import { syncApiKeysWithDb, seedKeysFromEnv, restoreExpiredKeys, getPoolStats } from './redis/keyPool.js';
import { cleanupExpiredSubscriptions } from './services/expiredSubscriptions.js';
import { createLogCleanup } from './services/logCleanup.js';
import { runDailyRotation, hydrateFromMongoIfNeeded, getYesterdayBoundsIST } from './services/dailySnapshot.js';
import { ensureInstallationIndexes } from './db/installations.js';
import { ensureRefreshTokenIndexes } from './db/refreshTokens.js';
import { ensureGatewayExecutionIndexes } from './gateway/executionIndexes.js';
import { ensureLiveSessionIndexes } from './db/gatewayLiveSessions.js';
import { enableGatewayQuotaRecovery, ensureGatewayQuotaReady, isGatewayQuotaRecoveryEnabled } from './redis/gatewayReservation.js';
import { gatewayQuotaJournal } from './db/gatewayQuotaJournal.js';
import { startGatewayReconciliation } from './gateway/gatewayReconciliationWorker.js';
import { runLiveTerminalRecoveryPage } from './gateway/live/liveTerminalRecovery.js';
import { drainFastFinishes } from './gateway/fast/executeFastRequest.js';
import { startFastPersistWorker, getPersistBacklog, getPersistBacklogAge, isPersistBacklogHigh } from './gateway/fast/persistWorker.js';
import { persistPressureShadow } from './gateway/persistPressureShadow.js';
import { usageFreshnessShadow } from './gateway/usageFreshnessShadow.js';
import { startGatewayKeyHealthSweep } from './gateway/keyHealthSweep.js';
import { shutdownHivemind } from './services/hivemind.js';
import { flushGatewayReleases } from './gateway/executeGatewayRequest.js';
import { isReady, markReady, markNotReady } from './middleware/readiness.js';
import { initializePersistence, warmGatewayQuota, finishBootstrap, runShutdownSteps } from './bootstrap.js';
import { createMonitoringSweep } from './services/monitoringSweep.js';
import { startAnnouncementCampaignWorker } from './services/announcementCampaignWorker.js';

const SUMMARY_WINDOW_MS = 5 * 60 * 1000;
const server = buildServer({ isReady });
let shuttingDown = false;
let stopMonitoring = () => {};
let stopAnnouncementDelivery = () => {};
const cleanupOldLogs = createLogCleanup({
  getDb, log: server.log, isStopping: () => shuttingDown || !isReady(),
});

// ── Startup Initialization Sequence ──────────────────────────────────────────

async function bootstrap() {
  // 1. Connect to MongoDB (Required for persistence)
  try {
    await initializePersistence({
      getDb,
      ensureIndexes: [
        ensureUserIndexes,
        ensureTicketIndexes,
        ensureTicketAttachmentIndexes,
        ensureLegacyUsageIndexes,
        ensureBatchQueueIntentIndexes,
        ...(config.flowScheduledTasksEnabled ? [flowScheduledStore.ensureIndexes] : []),
        ensureTicketTextIndex,
        ensureWhitelistIndexes,
        ensureAuditLogIndexes,
        ensureDeveloperApiKeyIndexes,
        ensureToolsIndexes,
        ensureInstallationIndexes,
        ensureRefreshTokenIndexes,
        ensureGatewayExecutionIndexes,
        ensureLiveSessionIndexes,
      ],
      ensureOwner,
      ownerEmail: config.ownerEmail,
    });
    server.log.info('[MongoDB] Connected');
  } catch (err) {
    server.log.error({ err }, '[Fatal] Could not initialize MongoDB persistence');
    throw err;
  }

  if (shuttingDown) return;
  await ensureSharedRedisPrimary(getActiveRedisUrl());
  if (shuttingDown) return;
  await getRedis().ping();
  if (shuttingDown) return;

  // 2. Load System Configuration from MongoDB into Redis
  try {
    const systemLoaded = await loadSystemConfigFromDb();
    if (systemLoaded) {
      server.log.info('[Bootstrap] System config restored from MongoDB');
    } else if (!shuttingDown) {
      await seedPlanLimitsToRedis();
      server.log.info('[Bootstrap] System config initialized with defaults');
    }
  } catch (err) {
    server.log.warn({ err }, '[Bootstrap] Failed to load system config');
  }

  if (shuttingDown) return;
  // 3. Load Model Configuration from MongoDB into Redis
  try {
    const modelsLoaded = await loadModelConfigFromDb();
    if (modelsLoaded) {
      server.log.info('[Bootstrap] Model config restored from MongoDB');
    }
  } catch (err) {
    server.log.warn({ err }, '[Bootstrap] Failed to load model config');
  }

  if (shuttingDown) return;
  // 4. Sycn API Key Pool from MongoDB
  try {
    const keysSynced = await syncApiKeysWithDb();
    if (keysSynced) {
      server.log.info('[Bootstrap] API key pool restored from MongoDB');
    } else if (config.legacyCredentialMode === 'encrypted') {
      server.log.warn('[Bootstrap] Encrypted credential pool is empty; stage and promote credentials before serving legacy traffic');
    } else if (!shuttingDown && config.geminiKeys.length > 0) {
      // Empty database — seed from Env for first-run backward compatibility
      await seedKeysFromEnv(config.geminiKeys);
      server.log.info(`[Bootstrap] API key pool seeded from GEMINI_KEYS (${config.geminiKeys.length} keys)`);
    } else {
      server.log.warn('[Bootstrap] API key pool is empty');
    }
  } catch (err) {
    server.log.warn({ err }, '[Bootstrap] Failed to sync API keys');
  }

  if (shuttingDown) return;
  // 4b. The AI gateway reads encrypted MongoDB credentials, not GEMINI_KEYS.
  // Seed them once when none exist, otherwise every gateway request returns 503.
  if (config.gatewayHttpEnabled || config.gatewayLiveEnabled) {
    try {
      const seeded = await seedGatewayCredentials({ keys: config.geminiKeys });
      if (seeded.status === 'seeded') {
        server.log.info(`[Bootstrap] Gateway credentials seeded from GEMINI_KEYS (${seeded.seeded})`);
      } else if (seeded.status === 'no_keys') {
        server.log.warn('[Bootstrap] No active gateway credentials and GEMINI_KEYS is empty; gateway requests will return 503');
      }
    } catch (err) {
      server.log.error({ err }, '[Bootstrap] Failed to seed gateway credentials (check CREDENTIAL_KMS_* and MongoDB)');
    }
  }

  if (shuttingDown) return;
  // 5. Start BullMQ worker
  startWorker(config.workerConcurrency);
  server.log.info(`[Worker] Started with concurrency ${config.workerConcurrency}`);

  // 6. Hydrate Redis with today's snapshot if data is missing (e.g. after nightly clear or restart)
  try {
    const hydration = await hydrateFromMongoIfNeeded();
    if (hydration.hydrated) {
      server.log.info({ keyStats: hydration.keyStats, models: hydration.models }, '[Bootstrap] Redis hydration completed');
    }
  } catch (err) {
    server.log.warn({ err }, '[Bootstrap] Failed to hydrate from snapshot');
  }
}

let stopKeyHealthSweep = () => {};
let stopBatchRefundSettlement = async () => {};
let stopBatchQueueRecovery = async () => {};
let stopFlowScheduledWorker = async () => {};
let stopLegacyUsageRefundRecovery = async () => {};
let stopTicketAttachmentCleanup = async () => {};
let stopDeveloperKeyArchival = async () => {};
let stopGatewayReconciliation = async () => {};
let stopLiveTerminalRecovery = async () => {};
let stopFastPersistWorker = async () => {};
let stopFastPathRefresh = () => {};
let developerKeySubscriber;
let stopApiKeyRingRefresh = () => {};

function warmQuotaForBootstrap() {
  // Journal every quota reservation so a failed-over Redis is rebuilt before it admits traffic.
  enableGatewayQuotaRecovery(gatewayQuotaJournal);
  return warmGatewayQuota({
    isEnabled: isGatewayQuotaRecoveryEnabled,
    ensureReady: ensureGatewayQuotaReady,
    log: server.log,
  });
}

function startPostBootstrapWorkers() {
  stopBatchRefundSettlement = startBatchRefundSettlement({ log: server.log });
  stopBatchQueueRecovery = startBatchQueueRecovery({ log: server.log });
  if(config.flowScheduledTasksEnabled) stopFlowScheduledWorker=startFlowScheduledWorker({store:flowScheduledStore,execute:async args=>(await import('./services/flowScheduledExecution.js')).executeFlowScheduledRun(args),log:server.log});
  stopLegacyUsageRefundRecovery = startLegacyUsageRefundRecovery({ log: server.log });
  stopTicketAttachmentCleanup = startTicketAttachmentCleanup({ log: server.log });
  stopGatewayReconciliation = startGatewayReconciliation({
    onReport: counts => server.log.info({ counts }, '[Gateway] Reconciliation scan finished'),
  });
  stopLiveTerminalRecovery = startGatewayReconciliation({
    runPage: runLiveTerminalRecoveryPage,
    onReport: counts => {
      if (counts.reconciled || counts.unavailable || counts.inconsistent || counts.scan_unavailable) {
        server.log.info({ counts }, '[Live] Terminal record reconciliation scan finished');
      }
    },
  });
  // Queue based fast path: results reach MongoDB through this worker, never from a request.
  // It always runs, so jobs queued before the owner turned the fast path off still reach MongoDB.
  stopFastPersistWorker = startFastPersistWorker({ log: server.log });
  stopFastPathRefresh = startFastPathRefresh();
  server.log.info('[Gateway] Fast path persist worker started');
  if (config.developerApiEnabled) {
    stopDeveloperKeyArchival = startDeveloperKeyArchival({ log: server.log });
    developerKeySubscriber = startKeyInvalidationSubscriber();
  }
  stopApiKeyRingRefresh = startApiKeyRingRefresh({ warmApi: config.developerApiEnabled });
  // Dead provider keys are removed from rotation at boot and every 30 minutes.
  stopKeyHealthSweep = startGatewayKeyHealthSweep({ onReport: counts => server.log.info({ counts }, '[Gateway] Key health sweep finished') });
  markReady();
  void ensureTelemetryIndexes().then(failed => {
    if (failed.length && !shuttingDown) server.log.warn({ failed }, '[MongoDB] Optional telemetry indexes unavailable');
  }).catch(() => {
    if (!shuttingDown) server.log.warn('[MongoDB] Optional telemetry indexes unavailable');
  });
  void ensurePremiumExpiryIndex().catch(() => {
    if (!shuttingDown) server.log.warn('[MongoDB] Optional subscription-expiry index unavailable');
  });
  void ensureBatchIndexes().catch(() => {
    if (!shuttingDown) server.log.warn('[MongoDB] Optional batch lookup index unavailable');
  });
  server.log.info({ sharedPoolMode: config.gatewaySharedPoolMode }, '[Bootstrap] Ready, /v1/* is now served');
  // Startup cleanups wait for bootstrap, as they did before.
  cleanupExpiredSubscriptions(server.log);
  cleanupOldLogs();
}

// ── Graceful Shutdown ────────────────────────────────────────────────────────

const handleShutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  markNotReady();
  server.log.info(`[OS] Received ${signal} — starting graceful shutdown...`);
  
  const clean = await runShutdownSteps([
    ['metrics monitoring', () => stopMonitoring()],
    ['announcement delivery scheduling', () => stopAnnouncementDelivery()],
    ['key health sweep', stopKeyHealthSweep],
    ['batch refund settlement', stopBatchRefundSettlement],
    ['batch queue recovery', stopBatchQueueRecovery],
    ['flow scheduled tasks', stopFlowScheduledWorker],
    ['legacy usage refund recovery', stopLegacyUsageRefundRecovery],
    ['ticket attachment cleanup', stopTicketAttachmentCleanup],
    ['developer key archival', stopDeveloperKeyArchival],
    ['API key ring refresh', stopApiKeyRingRefresh],
    ['HTTP listener', () => server.close()],
    ['gateway releases', flushGatewayReleases],
    ['fast finishes', async () => {
      const result = await drainFastFinishes();
      if (!result.drained) throw new Error('Fast finishes did not drain');
    }],
    ['fast path flag refresh', stopFastPathRefresh],
    ['fast persistence worker', stopFastPersistWorker],
    ['batch worker', stopWorker],
    ['batch queue', closeQueue],
    ['gateway reconciliation', stopGatewayReconciliation],
    ['live terminal recovery', stopLiveTerminalRecovery],
    ['developer key subscriber', () => developerKeySubscriber?.stop()],
    ['Hivemind Redis connection', shutdownHivemind],
    ['Redis connection', () => getRedis().quit()],
    ['MongoDB connection', closeDb],
  ], (step, err) => server.log.error({ step, err }, '[Shutdown] Cleanup failed'));

  process.exit(['uncaughtException', 'startupFailure'].includes(signal) || !clean ? 1 : 0);
};

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT',  () => handleShutdown('SIGINT'));

try {
  // Listen first, but install the signal handlers before startup can yield.
  await server.listen({ port: config.port, host: '0.0.0.0' });
  if (!shuttingDown) {
    void finishBootstrap({
      bootstrap, isDraining: () => shuttingDown,
      warmQuota: warmQuotaForBootstrap, startWorkers: startPostBootstrapWorkers,
    }).catch(err => {
      if (!shuttingDown) {
        server.log.error({ err }, '[Fatal] Bootstrap failed');
        void handleShutdown('startupFailure');
      }
    });
  }
} catch (err) {
  if (!shuttingDown) {
    server.log.error(err);
    await handleShutdown('startupFailure');
  }
}

process.on('uncaughtException', (err) => {
  server.log.error(err, '[Fatal] Uncaught Exception thrown');
  handleShutdown('uncaughtException');
});

process.on('unhandledRejection', (reason, promise) => {
  server.log.error({ promise, reason }, '[Fatal] Unhandled Rejection at Promise');
});

// ── Multi-Redis Failover & Syncing ──────────────────────────────────────────

// Managed Redis failover stays behind the configured primary endpoint.
// 2. Scheduled Background Sync: Keep all configured Redis instances updated every 3 hours
setInterval(async () => {
  try {
    await syncAllBackups();
  } catch (err) {
    server.log.error({ err }, '[Sync] Periodic backup sync failed');
  }
}, 3 * 60 * 60 * 1000); // 3 hours

// Repair the durable settings projection even on deployments with only one Redis.
let systemConfigRefresh = null;
setInterval(() => {
  if (shuttingDown || !isReady() || systemConfigRefresh) return;
  systemConfigRefresh = loadSystemConfigFromDb().catch(() => {
    server.log.warn('[Sync] Runtime settings projection could not be refreshed');
  }).finally(() => { systemConfigRefresh = null; });
}, 30_000).unref();

// 3. Key Pool Sync: Restore expired cooldown keys every 60s
setInterval(async () => {
  try {
    await restoreExpiredKeys();
  } catch (err) {
    server.log.error({ err }, '[keyPool] background sync failed');
  }
}, 60_000);

// 2. Metrics & Health: consolidated updates every 5 minutes (300s)
const monitoringSweep = createMonitoringSweep({
  async keyPool(signal) {
    const pool = await getPoolStats();
    if (!signal.aborted) sampleCredentialPoolCounts(pool);
  },
  async queue(signal) {
    const [counts, thresholdRaw] = await Promise.all([
      getQueue().getJobCounts('waiting', 'active', 'completed', 'failed'),
      getSystemConfig('alert_queue_threshold'),
    ]);
    if (signal.aborted) return;
    const { waiting = 0, active = 0, completed = 0, failed = 0 } = counts;
    for (const [state, count] of Object.entries({ waiting, active, completed, failed })) {
      queueSizeGauge.set({ state }, count);
    }
    workerActiveGauge.set(active);
    const threshold = parseInt(thresholdRaw, 10) || 100;
    if (waiting > threshold) notifyAdminQueueBacklog({ queueSize: waiting, threshold });
  },
  async failureRate(signal) {
    const [raw, failureCount] = await Promise.all([getSystemConfig('alert_failure_threshold'), getFailureRateCount(5)]);
    if (signal.aborted) return;
    if (failureCount === null) return 'unavailable';
    const failThreshold = parseInt(raw, 10) || 10;
    if (failureCount >= failThreshold) notifyAdminHighFailureRate({ failureCount, timeWindowMinutes: 5, threshold: failThreshold });
  },
  async persistence(signal) {
    const backlog = await getPersistBacklog();
    if (signal.aborted) return;
    if (backlog.length !== null) gatewayPersistBacklogGauge.set({ kind: 'length' }, backlog.length);
    if (backlog.pending !== null) gatewayPersistBacklogGauge.set({ kind: 'pending' }, backlog.pending);
    if (isPersistBacklogHigh(backlog)) server.log.error({ backlog }, '[gateway] persist backlog is high');
    try { if (config.gatewayDecisionShadowEnabled) persistPressureShadow.pending(backlog.pending); }
    catch { /* No impact on monitoring or alerts. */ }
    return backlog.length === null && backlog.pending === null ? 'unavailable' : undefined;
  },
  async persistenceAge(signal) {
    if (!config.gatewayDecisionShadowEnabled) return 'disabled';
    const age = await getPersistBacklogAge();
    if (!signal.aborted) usageFreshnessShadow.lag(age);
    return age == null ? 'unavailable' : undefined;
  },
}, { onStatus: (probe, status) => {
  if (status !== 'ok' && status !== 'disabled' && status !== 'stopped') {
    server.log.warn({ probe, status }, '[monitoring] Probe did not produce a fresh sample');
  }
} });
const monitoringInterval = setInterval(() => {
  if (!shuttingDown && isReady()) void monitoringSweep.run();
}, 300_000);
stopMonitoring = () => {
  clearInterval(monitoringInterval);
  monitoringSweep.stop();
};
/* eslint-enable no-inner-declarations */

// Heartbeat: Ping Frontend every 20 minutes to prevent cold starts/hibernation
// setInterval(async () => {
//   try {
//     const start = Date.now();
//     const res = await fetch(config.frontendUrl, { signal: AbortSignal.timeout(10000) });
//     const latency = Date.now() - start;
//     server.log.info({ 
//       url: config.frontendUrl, 
//       status: res.status, 
//       latency_ms: latency 
//     }, '[Heartbeat] Pinged Frontend');
//   } catch (err) {
//     server.log.warn({ 
//       url: config.frontendUrl, 
//       err: err.message 
//     }, '[Heartbeat] Failed to ping Frontend');
//   }
// }, 20 * 60 * 1000);

// Daily summary — fires once per day at 08:00 UTC
scheduleDailySummary();
stopAnnouncementDelivery = startAnnouncementCampaignWorker({ isReady, stopping: () => shuttingDown, log: server.log });

// Daily Redis rotation — fires at 12:00 AM IST (18:30 UTC)
scheduleDailyRotation();

// Drain expired subscriptions in bounded pages after bootstrap.
setInterval(() => {
  if (isReady() && !shuttingDown) void cleanupExpiredSubscriptions(server.log);
}, 5 * 60 * 1000).unref();

// Log Cleanup — delete high-volume request/error logs older than 15 days.
// FIX-4: `daily_snapshots` is the only long-term historical record and must
// NOT be purged on the 15-day cycle. Snapshots are tiny; we keep them.
// First run happens once bootstrap is ready; drive down any backlog in bounded hourly slices.
setInterval(cleanupOldLogs, 60 * 60 * 1000).unref();

// FIX-3 / FIX-5: Re-anchor each tick to wall-clock so we don't accumulate
// drift over weeks/months. computeNextFireTime is the single source of truth
// for both the first fire and every subsequent reschedule.
function todaySummaryStart(now) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8, 0, 0, 0));
}

function nextDailySummaryFire(now = new Date()) {
  const start = todaySummaryStart(now);
  if (now < start) return start;
  const recheck = new Date(now.getTime() + 60_000);
  if (recheck < start.getTime() + SUMMARY_WINDOW_MS) return recheck;
  start.setUTCDate(start.getUTCDate() + 1);
  return start;
}

function scheduleDailySummary() {
  async function tick() {
    if (shuttingDown) return;
    try {
      const now = new Date();
      const sinceStart = now - todaySummaryStart(now);
      if (isReady() && sinceStart >= 0 && sinceStart < SUMMARY_WINDOW_MS) await sendDailySummary();
    } catch {
      server.log.error('[daily-summary] delivery could not be confirmed');
    }
    if (!shuttingDown) setTimeout(tick, Math.max(1000, nextDailySummaryFire() - Date.now())).unref();
  }
  const now = new Date();
  const sinceStart = now - todaySummaryStart(now);
  const delay = sinceStart >= 0 && sinceStart < SUMMARY_WINDOW_MS ? 1000 : Math.max(1000, nextDailySummaryFire(now) - now);
  setTimeout(tick, delay).unref();
}

// 12:00 AM IST = 18:30 UTC (IST is UTC+5:30)
function nextDailyRotationFire() {
  const now = new Date();
  const nextMidnightIST = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 18, 30, 0, 0,
  ));
  if (now >= nextMidnightIST) nextMidnightIST.setUTCDate(nextMidnightIST.getUTCDate() + 1);
  return nextMidnightIST;
}

function scheduleDailyRotation() {
  const msUntilFirst = nextDailyRotationFire() - new Date();
  const hoursUntil = (msUntilFirst / 3600000).toFixed(1);
  server.log.info(`[DailyRotation] Next run in ${hoursUntil}h (12:00 AM IST)`);

  setTimeout(async function tick() {
    try {
      server.log.info('[DailyRotation] Starting midnight snapshot & cleanup...');
      const result = await runDailyRotation();
      server.log.info({ result }, '[DailyRotation] Completed successfully');
    } catch (err) {
      server.log.error({ err }, '[DailyRotation] Failed');
    }
    // Recompute next fire from wall-clock to self-correct any drift.
    const delay = Math.max(1000, nextDailyRotationFire() - Date.now());
    setTimeout(tick, delay);
  }, msUntilFirst);
}

async function sendDailySummary() {
  const { startUtc, endUtc } = getYesterdayBoundsIST();
  const summaryDate = startUtc.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const result = await notifyAdminScheduledDailySummary(summaryDate, async () => {
    const db = await getDb();

    const [stats] = await db.collection('requests').aggregate([
      { $match: { created_at: { $gte: startUtc, $lt: endUtc } } },
      {
        $group: {
          _id:             null,
          totalRequests:   { $sum: 1 },
          successRequests: { $sum: { $cond: [{ $eq: ['$status', 'success'] }, 1, 0] } },
          errorRequests:   { $sum: { $cond: [{ $ne:  ['$status', 'success'] }, 1, 0] } },
          avgLatencyMs:    { $avg: '$latency_ms' },
          maxLatencyMs:    { $max: '$latency_ms' },
        },
      },
    ]).toArray();

    const topModelDoc = await db.collection('requests').aggregate([
      { $match: { created_at: { $gte: startUtc, $lt: endUtc }, status: 'success' } },
      { $group: { _id: '$model', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 1 },
    ]).next();

    const redis = getRedis();
    const [activeKeys, totalUsers] = await Promise.all([
      redis.llen(KEY_ACTIVE_LIST),
      db.collection('users').countDocuments(),
    ]);

    return {
      totalRequests:   stats?.totalRequests   ?? 0,
      successRequests: stats?.successRequests ?? 0,
      errorRequests:   stats?.errorRequests   ?? 0,
      avgLatencyMs:    Math.round(stats?.avgLatencyMs ?? 0),
      maxLatencyMs:    stats?.maxLatencyMs    ?? 0,
      activeKeys,
      totalUsers,
      topModel:        topModelDoc?._id ?? null,
    };
  });
  if (result.status === 'unconfirmed' || result.status === 'collection_failed') {
    server.log.warn({ status: result.status, day: summaryDate }, '[daily-summary] requires review');
  }
}
