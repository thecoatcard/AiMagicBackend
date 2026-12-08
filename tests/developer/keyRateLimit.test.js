import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERRORS, openaiError } from '../../src/developer/errors.js';
import { checkKeyRate, setRateHeaders } from '../../src/developer/keyRateLimit.js';
import { KEY_REQUESTS_PER_MINUTE as limit } from '../../src/developer/limits.js';

const getRedis = vi.hoisted(() => vi.fn());
vi.mock('../../src/redis/client.js', () => ({ getRedis }));

const timestamp = 12_345;
const options = { now: () => timestamp };

describe('per-key request limits', () => {
  let multi;
  let exec;

  beforeEach(() => {
    const counters = new Map();
    exec = vi.fn();
    multi = vi.fn(() => {
      let key;
      const transaction = {
        incr: vi.fn(name => { key = name; return transaction; }),
        expire: vi.fn(() => transaction),
        exec: () => exec(key),
      };
      return transaction;
    });
    exec.mockImplementation(async key => {
      const count = (counters.get(key) ?? 0) + 1;
      counters.set(key, count);
      return [[null, count], [null, 1]];
    });
    getRedis.mockReset().mockReturnValue({ multi, status: 'ready' });
  });

  it('counts down headers, returns 429 with Retry-After, and resets at the minute boundary', async () => {
    let now = timestamp;
    const app = Fastify();
    app.get('/test', async (request, reply) => {
      const rate = await checkKeyRate('key-one', { now: () => now });
      setRateHeaders(reply, rate);
      if (!rate.allowed) return openaiError(reply, 429, ERRORS.rateLimitExceeded());
      return { ok: true };
    });
    try {
      for (let call = 1; call <= limit + 1; call += 1) {
        const response = await app.inject('/test');
        expect(response.headers['x-ratelimit-limit-requests']).toBe(String(limit));
        expect(response.headers['x-ratelimit-remaining-requests']).toBe(String(Math.max(0, limit - call)));
        expect(response.headers['x-ratelimit-reset-requests']).toBe('48s');
        if (call <= limit) {
          expect(response.statusCode).toBe(200);
          expect(response.headers['retry-after']).toBeUndefined();
        } else {
          expect(response.statusCode).toBe(429);
          expect(response.headers['retry-after']).toBe('48');
          expect(response.json().error).toMatchObject({ type: 'rate_limit_error', code: 'rate_limit_exceeded' });
        }
      }
      now = 60_000;
      const nextMinute = await app.inject('/test');
      expect(nextMinute.statusCode).toBe(200);
      expect(nextMinute.headers['x-ratelimit-remaining-requests']).toBe(String(limit - 1));
      expect(nextMinute.headers['x-ratelimit-reset-requests']).toBe('60s');
    } finally {
      await app.close();
    }
    const first = multi.mock.results[0].value;
    expect(first.incr).toHaveBeenCalledExactlyOnceWith('developer:rpm:key-one:0');
    expect(first.expire).toHaveBeenCalledExactlyOnceWith('developer:rpm:key-one:0', 120);
    expect(exec.mock.calls.at(-1)).toEqual(['developer:rpm:key-one:1']);
  });

  it('keeps independent minute budgets for each key', async () => {
    for (let count = 0; count < limit; count += 1) await checkKeyRate('key-one', options);
    expect((await checkKeyRate('key-one', options)).allowed).toBe(false);
    expect(await checkKeyRate('key-two', options)).toEqual({
      allowed: true, limit, remaining: limit - 1, resetSeconds: 48,
    });
  });

  it.each(['uninitialized', 'connecting', 'rejected', 'command error'])(
    'reports the counter unavailable with safe headers and warning for Redis %s', async reason => {
      const log = { warn: vi.fn() };
      if (reason === 'uninitialized') getRedis.mockImplementationOnce(() => { throw new Error('internal connection detail'); });
      if (reason === 'connecting') getRedis.mockReturnValueOnce({ multi, status: 'connecting' });
      if (reason === 'rejected') exec.mockRejectedValueOnce(new Error('internal connection detail'));
      if (reason === 'command error') exec.mockResolvedValueOnce([[null, 1], [new Error('internal connection detail')]]);
      expect(await checkKeyRate('key-one', { ...options, log })).toEqual({
        allowed: false, unavailable: true, limit, remaining: 0, resetSeconds: 48,
      });
      expect(log.warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain('internal connection detail');
      if (reason === 'connecting') expect(multi).not.toHaveBeenCalled();
    },
  );
});
