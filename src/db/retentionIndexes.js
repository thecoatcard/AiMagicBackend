import { getDb } from './client.js';

/**
 * Indexes that the retention purge scans with. The other collections already
 * have a usable one: gateway_requests, gateway_provider_attempts and
 * gateway_live_sessions use { state, updated_at }, installations use
 * revoked_at, audit_log uses created_at. Usage events had none by age.
 */
export async function ensureRetentionIndexes(db) {
  const database = db ?? await getDb();
  await database.collection('gateway_usage_events').createIndex({ occurred_at: 1, _id: 1 });
}
