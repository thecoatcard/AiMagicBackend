import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildGatewayUsageEvent } from '../src/db/gatewayUsageEvents.js';

export const WEB_USAGE_PAGE_SIZE = 25;

export function makeWebUsageHistory({ accountEmail, credentialId, now = Date.now() }) {
  return Array.from({ length: WEB_USAGE_PAGE_SIZE * 2 + 5 }, (_, index) => buildGatewayUsageEvent({
    accountEmail, credentialId, product: 'web', operation: 'web_chat', status: 'SUCCEEDED',
    attemptId: randomUUID(), requestId: randomUUID(), occurredAt: new Date(now - (index + 1) * 60_000),
    retries: index % 2, latencyMs: 100 + index, usage: { source: 'observed', inputTokens: 2, outputTokens: 3, totalTokens: 5 },
  }));
}

export function assertWebUsagePage(payload, rows, offset) {
  const expected = rows.slice(offset, offset + WEB_USAGE_PAGE_SIZE);
  assert.ok(expected.length > 0 && Array.isArray(payload?.events), 'Missing benchmark usage records');
  assert.deepEqual(payload.events.map(event => ({
    event_id: event.event_id, request_id: event.request_id, operation: event.operation, status: event.status,
    occurred_at: event.occurred_at, latency_ms: event.latency_ms, retries: event.retries, usage: event.usage,
  })), expected.map(row => ({
    event_id: row._id, request_id: row.request_id, operation: row.operation, status: row.status,
    occurred_at: row.occurred_at.toISOString(), latency_ms: row.latency_ms, retries: row.retries, usage: row.usage,
  })), 'Usage benchmark page must contain the expected web-account records');

  if (offset + expected.length < rows.length) assert.match(payload.next_cursor ?? '', /^[A-Za-z0-9_-]+$/);
  else assert.equal(payload.next_cursor, null);
  return payload.next_cursor;
}
