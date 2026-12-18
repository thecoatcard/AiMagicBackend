import { expect, it } from 'vitest';
import { assertWebUsagePage, makeWebUsageHistory, WEB_USAGE_PAGE_SIZE } from '../../scripts/benchmark-web-usage-fixture.mjs';

it('requires a full nonempty page and verifies that continuation belongs to the same web account fixture', () => {
  const rows = makeWebUsageHistory({
    accountEmail: 'web-fixture@example.test',
    credentialId: '83a70f5c-0d48-4d1f-b582-860c7cfaab27',
    now: Date.parse('2026-12-18T00:00:00Z'),
  });
  expect(rows).toHaveLength(55);
  expect(rows.every(row => row.account_email === 'web-fixture@example.test' && row.product === 'web')).toBe(true);
  const toPage = (slice, next_cursor) => ({
    events: slice.map(row => ({
      event_id: row._id, request_id: row.request_id, operation: row.operation, status: row.status,
      occurred_at: row.occurred_at.toISOString(), latency_ms: row.latency_ms, retries: row.retries, usage: row.usage,
    })),
    next_cursor,
  });
  const first = toPage(rows.slice(0, WEB_USAGE_PAGE_SIZE), 'first_cursor');
  const second = toPage(rows.slice(WEB_USAGE_PAGE_SIZE, 2 * WEB_USAGE_PAGE_SIZE), 'second_cursor');
  expect(assertWebUsagePage(first, rows, 0)).toBe('first_cursor');
  expect(assertWebUsagePage(second, rows, WEB_USAGE_PAGE_SIZE)).toBe('second_cursor');
  expect(() => assertWebUsagePage(first, rows, WEB_USAGE_PAGE_SIZE)).toThrow('expected web-account records');
  expect(() => assertWebUsagePage({ events: [], next_cursor: null }, rows, 0)).toThrow('expected web-account records');
  expect(() => assertWebUsagePage({ ...first, next_cursor: null }, rows, 0)).toThrow();
});
