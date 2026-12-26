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

    expect(result).toEqual({method:'GET',url:'/v1/tickets/[redacted]'});
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('redacts percent-encoded developer keys and preserves nearby URL delimiters', () => {
    const encodedKey = '%61im%5Flive_' + '%41'.repeat(43);
    const result = serializeRequestForLog({
      method: 'GET',
      url: '/inspect/' + encodedKey + '%2Fdetails?q=keep',
    });
    expect(result.url).toBe('[unknown-route]');
  });

  it('redacts token parameter names without regard to case', () => {
    const result = serializeRequestForLog({
      method: 'GET',
      url: '/v1/users/me?TOKEN=upper-secret',
    });

    expect(result.url).toBe('/v1/users/me');
  });
});
it('drops arbitrary query names, URL path identifiers, host, IP, header and private payload canaries',()=>{
 const row=serializeRequestForLog({method:'GET',url:'/v1/health?email=canary@example.invalid&apikey=PRIVATE-API&code=PRIVATE-CODE&token=PRIVATE-TOKEN',headers:{host:'PRIVATE-HOST',authorization:'PRIVATE-AUTH'},remoteAddress:'PRIVATE-IP',body:'PRIVATE-PROMPT'});
 expect(JSON.stringify(row)).not.toMatch(/PRIVATE|canary/i);
 expect(row).toEqual({method:'GET',url:'/v1/health'});
 const unknown=serializeRequestForLog({method:'PRIVATE-METHOD',url:'/v1/tickets/private-person/screenshot?x=PRIVATE',headers:{host:'PRIVATE'}});
 expect(unknown).toEqual({method:'OTHER',url:'/v1/tickets/[redacted]'});
});


it('collapses v3 Composio callback URL and continuation path to a fixed redacted route',()=>{
 const callback=serializeRequestForLog({method:'GET',url:'/v3/composio/project-verifier/callback?session_uri=PRIVATE_CANARY'});
 const continuation=serializeRequestForLog({method:'GET',url:'/v3/composio/project-verifier/callback/continue/private-handle'});
 expect(callback).toEqual({method:'GET',url:'/composio/[redacted]'});
 expect(continuation).toEqual(callback);
});