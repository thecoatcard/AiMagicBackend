import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { preflightLegacyCredentials } from '../../src/credentials/legacyMigrationPreflight.js';

const legacy = (tag, status = 'active', fields = {}) => ({
  key: `fixture-provider-key-${tag}`,
  status,
  ...fields,
});

describe('legacy credential migration preflight', () => {
  it('accepts active, expired cooldown, and compromised disabled records', async () => {
    const records = [
      legacy('a'),
      legacy('b', 'cooldown', { cooldown_until: new Date(0) }),
      legacy('c', 'disabled', { cooldown_until: null, last_reason: 'key_revoked' }),
    ];

    await expect(preflightLegacyCredentials(records)).resolves.toEqual({
      status: 'ready', scanned: 3, ready: 3, invalid: 0, duplicates: 0, limitExceeded: false,
    });
  });

  it('blocks malformed rows and active rows marked compromised', async () => {
    const records = [
      null,
      legacy('short', 'active', { key: 'short' }),
      legacy('whitespace', 'active', { key: 'fixture-key\r\n' }),
      legacy('unknown', 'pending'),
      legacy('bad-date', 'cooldown', { cooldown_until: new Date(NaN) }),
      legacy('missing-date', 'cooldown'),
      legacy('leaked', 'active', { last_reason: 'key_leaked' }),
      legacy('revoked', 'cooldown', { cooldown_until: new Date(), last_reason: 'key_revoked' }),
      legacy('invalid-active', 'active', { cooldown_until: new Date() }),
    ];

    await expect(preflightLegacyCredentials(records)).resolves.toEqual({
      status: 'blocked', scanned: records.length, ready: 0, invalid: records.length, duplicates: 0, limitExceeded: false,
    });
  });

  it('blocks duplicate material regardless of row order or state and reports aggregates only', async () => {
    const duplicate = legacy('duplicate');
    const records = [
      duplicate,
      { ...duplicate, status: 'disabled' },
      { ...duplicate, status: 'unknown' },
      legacy('unique'),
    ];
    const report = await preflightLegacyCredentials(records);

    expect(report).toEqual({
      status: 'blocked', scanned: 4, ready: 1, invalid: 1, duplicates: 2, limitExceeded: false,
    });
    expect(await preflightLegacyCredentials([...records].reverse())).toEqual(report);
    expect(JSON.stringify(report)).not.toContain(duplicate.key);
    expect(JSON.stringify(report)).not.toContain(createHash('sha256').update(duplicate.key).digest('hex'));
  });

  it('blocks partial results, closes the iterator and reads at most one extra record', async () => {
    let yielded = 0;
    let closed = false;
    async function* records() {
      try {
        for (let i = 0; i < 10; i++) {
          yielded++;
          yield legacy(i);
        }
      } finally {
        closed = true;
      }
    }

    await expect(preflightLegacyCredentials(records(), { maxRecords: 2 })).resolves.toEqual({
      status: 'blocked', scanned: 2, ready: 2, invalid: 0, duplicates: 0, limitExceeded: true,
    });
    expect(yielded).toBe(3);
    expect(closed).toBe(true);
    expect(await preflightLegacyCredentials([legacy('a'), legacy('b')], { maxRecords: 2 })).toMatchObject({
      status: 'ready', scanned: 2, limitExceeded: false,
    });
  });

  it('fails with a fixed message if a cursor cannot be read', async () => {
    async function* records() {
      yield legacy('before-failure');
      throw new Error('fixture-sensitive-connection-detail');
    }

    const preflight = preflightLegacyCredentials(records());
    await expect(preflight).rejects.toMatchObject({
      code: 'CREDENTIAL_PREFLIGHT_READ_FAILED',
      message: 'Could not read legacy credential records',
    });
    await expect(preflight).rejects.not.toHaveProperty('cause');
    await expect(preflightLegacyCredentials([], { maxRecords: Infinity })).rejects.toThrow(RangeError);
  });
});
