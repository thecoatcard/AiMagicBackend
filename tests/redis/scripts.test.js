import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { runScript } from '../../src/redis/scripts.js';

const sha = (s) => createHash('sha1').update(s).digest('hex');

describe('runScript', () => {
  it("uses evalsha with the script's sha1", async () => {
    const script = 'return redis.call("GET", KEYS[1])';
    const redis = { evalsha: vi.fn().mockResolvedValue('v'), eval: vi.fn() };
    expect(await runScript(redis, script, 1, 'k', 'a')).toBe('v');
    expect(redis.evalsha).toHaveBeenCalledWith(sha(script), 1, 'k', 'a');
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('falls back to eval once on NOSCRIPT', async () => {
    const script = 'return 1 -- noscript';
    const redis = {
      evalsha: vi.fn().mockRejectedValue(new Error('NOSCRIPT No matching script. Please use EVAL.')),
      eval: vi.fn().mockResolvedValue(1),
    };
    expect(await runScript(redis, script, 2, 'a', 'b', 3)).toBe(1);
    expect(redis.evalsha).toHaveBeenCalledTimes(1);
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(redis.eval).toHaveBeenCalledWith(script, 2, 'a', 'b', 3);
  });

  it('rethrows other evalsha errors without calling eval', async () => {
    const redis = { evalsha: vi.fn().mockRejectedValue(new Error('ERR boom')), eval: vi.fn() };
    await expect(runScript(redis, 'return 2', 0)).rejects.toThrow('ERR boom');
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('calls eval when the client has no evalsha', async () => {
    const redis = { eval: vi.fn().mockResolvedValue(5) };
    expect(await runScript(redis, 'return 3', 1, 'k')).toBe(5);
    expect(redis.eval).toHaveBeenCalledWith('return 3', 1, 'k');
  });
});
