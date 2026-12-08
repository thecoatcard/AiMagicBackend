import { describe, expect, it } from 'vitest';
import { serializeRequestForLog } from '../../src/logging/requestSerializer.js';

describe('serializeRequestForLog', () => {
  it('redacts query tokens while preserving other request context', () => {
    const secret = 'sensitive-bearer-token';
    const result = serializeRequestForLog({
      method: 'GET',
      url: `/v1/tickets/123/screenshot?token=${secret}&msg_idx=2`,
      headers: { host: 'api.example.test' },
      socket: { remoteAddress: '127.0.0.1', remotePort: 4321 },
    });

    expect(result).toEqual({
      method: 'GET',
      url: '/v1/tickets/123/screenshot?token=REDACTED&msg_idx=2',
      host: 'api.example.test',
      remoteAddress: '127.0.0.1',
      remotePort: 4321,
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('redacts percent-encoded developer keys and preserves nearby URL delimiters', () => {
    const encodedKey = '%61im%5Flive_' + '%41'.repeat(43);
    const result = serializeRequestForLog({
      method: 'GET',
      url: '/inspect/' + encodedKey + '%2Fdetails?q=keep',
    });
    expect(result.url).toBe('/inspect/REDACTED%2Fdetails?q=keep');
  });

  it('redacts token parameter names without regard to case', () => {
    const result = serializeRequestForLog({
      method: 'GET',
      url: '/v1/users/me?TOKEN=upper-secret',
    });

    expect(result.url).toBe('/v1/users/me?TOKEN=REDACTED');
  });
});
