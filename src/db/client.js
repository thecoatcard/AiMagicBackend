import { MongoClient } from 'mongodb';
import { config } from '../config.js';

// Promise-based singleton — safe for concurrent startup calls
let _connectingPromise = null;
let _db = null;
let _client = null;

export async function getDb() {
  if (_db) return _db;

  // If already connecting, wait for the same promise rather than opening a second connection
  if (!_connectingPromise) {
    _connectingPromise = (async () => {
      const client = new MongoClient(config.mongodbUri, {
        maxPoolSize: 100,
        // Warm connections: a new TLS connection to a remote region costs several round trips.
        minPoolSize: 5,
        serverSelectionTimeoutMS: 5000,
      });

      try {
        await client.connect();
        const db = client.db(config.mongodbName);

        console.info('[MongoDB] connected to', config.mongodbName);
        _client = client;
        _db = db;
        return db;
      } catch (err) {
        await client.close().catch(() => {});
        throw err;
      }
    })().catch((err) => {
      _connectingPromise = null; // allow retry on next call
      throw err;
    });
  }

  return _connectingPromise;
}

/**
 * Optional query-performance indexes. Startup schedules these once after
 * required persistence is ready; operational reads do not perform DDL.
 */
export async function ensureTelemetryIndexes() {
  const db = await getDb();
  const targets = [
    ['requests', [
      { key: { created_at: -1 } },
      { key: { api_key_masked: 1, created_at: -1 } },
      { key: { model: 1, created_at: -1 } },
      { key: { status: 1 } },
      { key: { user_email: 1, created_at: -1 } },
    ]],
    ['users', [{ key: { referred_by: 1, created_at: -1, _id: -1 } }]],
    ['notification_delivery_receipts', [{ key: { expires_at: 1 }, expireAfterSeconds: 0 }]],
    ['announcements', [
      { key: { created_at: -1, _id: -1 } },
      { key: { target_audience: 1, created_at: -1, _id: -1 } },
      { key: { 'campaign.state': 1, 'campaign.next_run_at': 1, _id: 1 } },
    ]],
    ['announcement_delivery_receipts', [{ key: { campaign_id: 1, phase: 1 } }]],
    ['batch_execution_results', [{ key: { expires_at: 1 }, expireAfterSeconds: 0 }]],
    ['batch_execution_receipts', [{ key: { 'refund.state': 1, 'refund.retry_at': 1, _id: 1 } }]],
    ['errors', [
      { key: { timestamp: -1 } },
      { key: { type: 1 } },
      { key: { model: 1 } },
    ]],
  ];
  const results = await Promise.allSettled(targets.map(async ([name, indexes]) =>
    db.collection(name).createIndexes(indexes, { maxTimeMS: 5000 })));
  return results.flatMap((result, index) => result.status === 'rejected' ? [targets[index][0]] : []);
}

/**
 * Close the MongoDB connection gracefully.
 */
export async function closeDb() {
  if (_connectingPromise && !_client) {
    await _connectingPromise.catch(() => {});
  }

  if (_client) {
    await _client.close();
    _client = null;
    _db = null;
    _connectingPromise = null;
  }
}
