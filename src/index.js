import { config } from './config.js';
import { buildServer } from './server.js';
import { getDb, closeDb } from './db/client.js';
import { ensureUserIndexes, ensureOwner, revertExpiredPremiums } from './db/users.js';
import { ensureTicketIndexes, ensureTicketTextIndex } from './db/tickets.js';
import { ensureToolsIndexes } from './db/tools.js';
import { ensureWhitelistIndexes } from './db/whitelist.js';
import { ensureAuditLogIndexes } from './db/auditLog.js';
import { ensureDeveloperApiKeyIndexes } from './db/developerApiKeys.js';
import { startKeyInvalidationSubscriber } from './developer/keyCache.js';
import { seedGatewayCredentials } from './credentials/seedGatewayCredentials.js';
import { startWorker, stopWorker } from './queue/worker.js';
import { getQueue, closeQueue } from './queue/index.js';
import { getRedis, redisEvents } from './redis/client.js';
import { syncAllBackups, warmupRedis } from './redis/sync.js';
import { activeKeysGauge, cooldownKeysGauge, gatewayPersistBacklogGauge, queueSizeGauge, workerActiveGauge } from './metrics/index.js';
import { notifyAdminQueueBacklog, notifyAdminDailySummary, notifyAdminHighFailureRate } from './services/notifications.js';
import { startFastPathRefresh } from './gateway/fast/fastPathFlag.js';
import { loadSystemConfigFromDb, seedPlanLimitsToRedis, getFailureRateCount, getSystemConfig } from './redis/systemConfig.js';
import { loadModelConfigFromDb } from './redis/modelConfig.js';
import { ACTIVE_LIST as KEY_ACTIVE_LIST } from './redis/keyPoolNames.js';
import { syncApiKeysWithDb, seedKeysFromEnv, restoreExpiredKeys, getPoolStats } from './redis/keyPool.js';
import { invalidateUserLimitsCache } from './middleware/rateLimiter.js';
import { invalidateSession } from './auth/session.js';
import { writeAuditLog } from './db/auditLog.js';
import { runDailyRotation, hydrateFromMongoIfNeeded, getYesterdayBoundsIST } from './services/dailySnapshot.js';
import { ensureInstallationIndexes } from './db/installations.js';
import { ensureRefreshTokenIndexes } from './db/refreshTokens.js';
import { ensureGatewayExecutionIndexes } from './gateway/executionIndexes.js';
import { ensureLiveSessionIndexes } from './db/gatewayLiveSessions.js';
import { enableGatewayQuotaRecovery, ensureGatewayQuotaReady, isGatewayQuotaRecoveryEnabled } from './redis/gatewayReservation.js';
import { gatewayQuotaJournal } from './db/gatewayQuotaJournal.js';
import { startGatewayReconciliation } from './gateway/gatewayReconciliationWorker.js';
import { flushFastFinishes } from './gateway/fast/executeFastRequest.js';
import { startFastPersistWorker, getPersistBacklog, isPersistBacklogHigh } from './gateway/fast/persistWorker.js';
import { startGatewayKeyHealthSweep } from './gateway/keyHealthSweep.js';
import { flushGatewayReleases } from './gateway/executeGatewayRequest.js';
import { isReady, markReady } from './middleware/readiness.js';
import { initializePersistence, warmGatewayQuota } from './bootstrap.js';

const server = buildServer({ isReady });

// Listen first so the platform sees the port at once. /v1/* answers 503 until bootstrap is done.
try {
  await server.listen({ port: config.port, host: '0.0.0.0' });
} catch (err) {
  server.log.error(err);
  process.exit(1);
}

// ── Startup Initialization Sequence ──────────────────────────────────────────

async function bootstrap() {
  // 1. Connect to MongoDB (Required for persistence)
  try {
    await initializePersistence({
      getDb,
      ensureIndexes: [
        ensureUserIndexes,
        ensureTicketIndexes,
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

  await getRedis().ping();

  // 2. Load System Configuration from MongoDB into Redis
  try {
    const systemLoaded = await loadSystemConfigFromDb();
    if (systemLoaded) {
      server.log.info('[Bootstrap] System config restored from MongoDB');
    } else {
      await seedPlanLimitsToRedis();
      server.log.info('[Bootstrap] System config initialized with defaults');
    }
  } catch (err) {
    server.log.warn({ err }, '[Bootstrap] Failed to load system config');
  }

  // 3. Load Model Configuration from MongoDB into Redis
  try {
    const modelsLoaded = await loadModelConfigFromDb();
    if (modelsLoaded) {
      server.log.info('[Bootstrap] Model config restored from MongoDB');
    }
  } catch (err) {
    server.log.warn({ err }, '[Bootstrap] Failed to load model config');
  }

  // 4. Sycn API Key Pool from MongoDB
  try {
    const keysSynced = await syncApiKeysWithDb();
    if (keysSynced) {
      server.log.info('[Bootstrap] API key pool restored from MongoDB');
    } else if (config.legacyCredentialMode === 'encrypted') {
      server.log.warn('[Bootstrap] Encrypted credential pool is empty; stage and promote credentials before serving legacy traffic');
    } else if (config.geminiKeys.length > 0) {
      // Empty database — seed from Env for first-run backward compatibility
      await seedKeysFromEnv(config.geminiKeys);
      server.log.info(`[Bootstrap] API key pool seeded from GEMINI_KEYS (${config.geminiKeys.length} keys)`);
    } else {
      server.log.warn('[Bootstrap] API key pool is empty');
    }
  } catch (err) {
    server.log.warn({ err }, '[Bootstrap] Failed to sync API keys');
  }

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
let stopGatewayReconciliation = async () => {};
let stopFastPersistWorker = async () => {};
let stopFastPathRefresh = () => {};
let developerKeySubscriber;

bootstrap().then(async () => {
  // Journal every quota reservation so a failed-over Redis is rebuilt before it admits traffic.
  enableGatewayQuotaRecovery(gatewayQuotaJournal);
  // Do the first quota check now rather than on the first fast request. Never blocks startup.
  await warmGatewayQuota({
    isEnabled: isGatewayQuotaRecoveryEnabled,
    ensureReady: ensureGatewayQuotaReady,
    log: server.log,
  });
  stopGatewayReconciliation = startGatewayReconciliation({
    onReport: counts => server.log.info({ counts }, '[Gateway] Reconciliation scan finished'),
  });
  // Queue based fast path: results reach MongoDB through this worker, never from a request.
  // It always runs, so jobs queued before the owner turned the fast path off still reach MongoDB.
  stopFastPersistWorker = startFastPersistWorker({ log: server.log });
  stopFastPathRefresh = startFastPathRefresh();
  server.log.info('[Gateway] Fast path persist worker started');
  if (config.developerApiEnabled) {
    developerKeySubscriber = startKeyInvalidationSubscriber();
  }
  markReady();
  // Dead provider keys are removed from rotation at boot and every 30 minutes.
  stopKeyHealthSweep = startGatewayKeyHealthSweep({ onReport: counts => server.log.info({ counts }, '[Gateway] Key health sweep finished') });
  server.log.info('[Bootstrap] Ready, /v1/* is now served');
  // Startup cleanups wait for bootstrap, as they did before.
  cleanupExpiredSubscriptions();
  cleanupOldLogs();
}).catch(err => {
  server.log.error({ err }, '[Fatal] Bootstrap failed');
  process.exit(1);
});

// ── Graceful Shutdown ────────────────────────────────────────────────────────

let shuttingDown = false;
const handleShutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  stopKeyHealthSweep();
  server.log.info(`[OS] Received ${signal} — starting graceful shutdown...`);
  
  // 1. Stop taking NEW HTTP requests first
  await server.close();
  server.log.info('[Server] HTTP listener closed');
  await flushGatewayReleases();
  await flushFastFinishes();
  stopFastPathRefresh();
  await stopFastPersistWorker();

  // 2. Stop the worker (waits for active jobs to finish)
  await stopWorker();
  await closeQueue();
  await stopGatewayReconciliation();

  // 3. Close Redis and MongoDB connections
  developerKeySubscriber?.stop();
  const redis = getRedis();
  await redis.quit();
  server.log.info('[Redis] Connection closed');

  await closeDb();
  server.log.info('[MongoDB] Connection closed');

  process.exit(signal === 'uncaughtException' ? 1 : 0);
};

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT',  () => handleShutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  server.log.error(err, '[Fatal] Uncaught Exception thrown');
  handleShutdown('uncaughtException');
});

process.on('unhandledRejection', (reason, promise) => {
  server.log.error({ promise, reason }, '[Fatal] Unhandled Rejection at Promise');
});

// ── Multi-Redis Failover & Syncing ──────────────────────────────────────────

// 1. Handle Failover Event: When Redis switches, we must re-seed it from MongoDB
redisEvents.on('failover', async ({ url }) => {
  server.log.warn(`[Failover] New active Redis detected: ${url.split('@').pop()}`);
  try {
    // Sync "as needed" - fresh bootstrap on the new instance
    await warmupRedis(url);
    server.log.info('[Failover] System re-bootstrapped on new Redis instance');
  } catch (err) {
    server.log.error({ err }, '[Failover] Failed to re-bootstrap after switch');
  }
});

// 2. Scheduled Background Sync: Keep all configured Redis instances updated every 3 hours
setInterval(async () => {
  try {
    await syncAllBackups();
  } catch (err) {
    server.log.error({ err }, '[Sync] Periodic backup sync failed');
  }
}, 3 * 60 * 60 * 1000); // 3 hours

// 3. Key Pool Sync: Restore expired cooldown keys every 60s
setInterval(async () => {
  try {
    await restoreExpiredKeys();
  } catch (err) {
    server.log.error({ err }, '[keyPool] background sync failed');
  }
}, 60_000);

// 2. Metrics & Health: consolidated updates every 5 minutes (300s)
setInterval(async () => {
  try {
    const redis = getRedis();
    const queue = getQueue();

    // A. Key Pool Stats
    const pool = await getPoolStats();
    activeKeysGauge.set(pool.active);
    cooldownKeysGauge.set(pool.cooldown);

    // B. Queue Stats & Backlog Alerting
    const [counts, thresholdRaw] = await Promise.all([
      queue.getJobCounts('waiting', 'active', 'completed', 'failed'),
      getSystemConfig('alert_queue_threshold'),
    ]);
    const { waiting = 0, active = 0, completed = 0, failed = 0 } = counts;
    queueSizeGauge.set({ state: 'waiting' },   waiting);
    queueSizeGauge.set({ state: 'active' },    active);
    queueSizeGauge.set({ state: 'completed' }, completed);
    queueSizeGauge.set({ state: 'failed' },    failed);
    workerActiveGauge.set(active);

    const threshold = parseInt(thresholdRaw, 10) || 100;
    if (waiting > threshold) {
      notifyAdminQueueBacklog({ queueSize: waiting, threshold });
    }

    // C. Failure Rate Monitor
    const failThresholdRaw = await getSystemConfig('alert_failure_threshold');
    const failThreshold = parseInt(failThresholdRaw, 10) || 10;
    const failureCount = await getFailureRateCount(5);
    if (failureCount >= failThreshold) {
      notifyAdminHighFailureRate({ failureCount, timeWindowMinutes: 5, threshold: failThreshold });
    }

    // D. Fast path persist backlog (getPersistBacklog never throws; length is null when Redis fails)
    const backlog = await getPersistBacklog();
    if (backlog.length !== null) gatewayPersistBacklogGauge.set({ kind: 'length' }, backlog.length);
    if (backlog.pending !== null) gatewayPersistBacklogGauge.set({ kind: 'pending' }, backlog.pending);
    if (isPersistBacklogHigh(backlog)) {
      server.log.error({ backlog }, '[gateway] persist backlog is high');
    }

  } catch (err) {
    server.log.error({ err }, '[monitoring] consolidated background job failed');
  }
}, 300_000);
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

// Daily Redis rotation — fires at 12:00 AM IST (18:30 UTC)
scheduleDailyRotation();

// Premium Expiry Cleanup — runs once on startup and then every hour
async function cleanupExpiredSubscriptions() {
  try {
    const { reverted, emails = [] } = await revertExpiredPremiums();
    if (reverted > 0) {
      server.log.info({ count: reverted }, '[Subscriptions] Auto-downgraded expired premium accounts');
      // Invalidate Redis caches for these users
      await Promise.all(emails.map(email => invalidateUserLimitsCache(email).catch(() => {})));

      // Invalidate active sessions so JWTs encoding the stale plan='premium'
      // can no longer be used. Each call is wrapped so one failure doesn't
      // stop the loop.
      await Promise.all(emails.map(email =>
        invalidateSession(email).catch(err => {
          server.log.warn({ err, email }, '[Subscriptions] Failed to invalidate session for downgraded user');
        })
      ));

      // Write to audit log
      writeAuditLog({
        actorEmail: 'system-worker',
        action:     'auto_downgrade',
        meta:       { emails, count: reverted, reason: 'expiry' },
      });
    }
  } catch (err) {
    server.log.error({ err }, '[Subscriptions] Cleanup task failed');
  }
}

// First run happens once bootstrap is ready, then every hour
setInterval(cleanupExpiredSubscriptions, 60 * 60 * 1000);

// Log Cleanup — delete high-volume request/error logs older than 15 days.
// FIX-4: `daily_snapshots` is the only long-term historical record and must
// NOT be purged on the 15-day cycle. Snapshots are tiny; we keep them.
async function cleanupOldLogs() {
  try {
    const db = await getDb();
    const cutoff = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);

    const [reqResult, errResult] = await Promise.all([
      db.collection('requests').deleteMany({ created_at: { $lt: cutoff } }),
      db.collection('errors').deleteMany({ timestamp: { $lt: cutoff } }),
    ]);

    const total = (reqResult.deletedCount || 0) + (errResult.deletedCount || 0);
    if (total > 0) {
      server.log.info({
        requests: reqResult.deletedCount,
        errors: errResult.deletedCount,
      }, `[LogCleanup] Deleted ${total} documents older than 15 days`);
    }
  } catch (err) {
    server.log.error({ err }, '[LogCleanup] Failed to clean old logs');
  }
}

// First run happens once bootstrap is ready, then every 24 hours
setInterval(cleanupOldLogs, 24 * 60 * 60 * 1000);

// FIX-3 / FIX-5: Re-anchor each tick to wall-clock so we don't accumulate
// drift over weeks/months. computeNextFireTime is the single source of truth
// for both the first fire and every subsequent reschedule.
function nextDailySummaryFire() {
  const now = new Date();
  const next8am = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8, 0, 0, 0,
  ));
  if (now >= next8am) next8am.setUTCDate(next8am.getUTCDate() + 1);
  return next8am;
}

function scheduleDailySummary() {
  const msUntilFirst = nextDailySummaryFire() - new Date();

  setTimeout(async function tick() {
    try {
      await sendDailySummary();
    } catch (err) {
      server.log.error({ err }, '[daily-summary] tick failed');
    }
    // Recompute next fire from wall-clock to self-correct any drift.
    const delay = Math.max(1000, nextDailySummaryFire() - Date.now());
    setTimeout(tick, delay);
  }, msUntilFirst);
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
  try {
    const db = await getDb();
    // FIX-3: true IST calendar-day window for "yesterday" — no rolling 24h.
    const { startUtc, endUtc } = getYesterdayBoundsIST();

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

    const summaryDate = startUtc.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    await notifyAdminDailySummary({
      date:            summaryDate,
      totalRequests:   stats?.totalRequests   ?? 0,
      successRequests: stats?.successRequests ?? 0,
      errorRequests:   stats?.errorRequests   ?? 0,
      avgLatencyMs:    Math.round(stats?.avgLatencyMs ?? 0),
      maxLatencyMs:    stats?.maxLatencyMs    ?? 0,
      activeKeys,
      totalUsers,
      topModel:        topModelDoc?._id ?? null,
    });
  } catch (err) {
    server.log.error({ err }, '[daily-summary] failed to send');
  }
}
