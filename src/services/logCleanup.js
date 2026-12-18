const RETENTION_MS = 15 * 86_400_000;
const PAGE_SIZE = 500;
const MAX_PAGES = 10;
const TIMEOUT_MS = 5_000;
// daily_snapshots is the long-term historical record and is deliberately excluded.
const TARGETS = [['requests', 'created_at'], ['errors', 'timestamp']];

async function purge(collection, field, cutoff, isStopping) {
  const expired = { [field]: { $lt: cutoff } };
  let deleted = 0;
  for (let page = 0; page < MAX_PAGES && !isStopping(); page++) {
    const rows = await collection.find(expired, { projection: { _id: 1 }, timeoutMS: TIMEOUT_MS })
      .sort({ [field]: 1 }).limit(PAGE_SIZE).toArray();
    if (!rows.length || isStopping()) break;
    const result = await collection.deleteMany(
      { ...expired, _id: { $in: rows.map(row => row._id) } },
      { timeoutMS: TIMEOUT_MS },
    );
    if (!result.acknowledged) throw new Error('Retention delete was not acknowledged');
    deleted += result.deletedCount;
    if (rows.length < PAGE_SIZE) break;
  }
  return deleted;
}

export function createLogCleanup({ getDb, log, now = Date.now, isStopping = () => false }) {
  let inFlight = false;
  return async function cleanupOldLogs() {
    if (inFlight || isStopping()) return;
    inFlight = true;
    try {
      const cutoff = new Date(now() - RETENTION_MS);
      const db = await getDb();
      const results = await Promise.allSettled(TARGETS.map(async ([name, field]) =>
        purge(db.collection(name), field, cutoff, isStopping)));
      const counts = Object.fromEntries(results.map((result, idx) => {
        const [collection] = TARGETS[idx];
        if (result.status === 'fulfilled') return [collection, result.value];
        log.error({ collection }, '[LogCleanup] Could not confirm cleanup for collection');
        return [collection, null];
      }));
      if (Object.values(counts).some(count => count > 0)) {
        log.info(counts, '[LogCleanup] Deleted expired logs');
      }
    } catch {
      log.error('[LogCleanup] Could not start log cleanup');
    } finally {
      inFlight = false;
    }
  };
}
