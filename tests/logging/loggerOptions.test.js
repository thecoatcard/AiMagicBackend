import { describe, expect, it } from 'vitest';
import { buildLoggerOptions } from '../../src/logging/loggerOptions.js';
import { serializeRequestForLog } from '../../src/logging/requestSerializer.js';

describe('buildLoggerOptions', () => {
  it('has no pretty transport in production', () => {
    expect(buildLoggerOptions({ env: 'production', isTTY: true }).transport).toBeUndefined();
  });

  it('has no pretty transport when stdout is not a terminal', () => {
    expect(buildLoggerOptions({ env: 'development', isTTY: false }).transport).toBeUndefined();
    expect(buildLoggerOptions({ env: undefined, isTTY: undefined }).transport).toBeUndefined();
  });

  it('uses pretty transport for local development in a terminal', () => {
    expect(buildLoggerOptions({ env: 'development', isTTY: true }).transport).toEqual({
      target: 'pino-pretty',
      options: { colorize: true },
    });
  });

  it('always uses the request serializer', () => {
    for (const o of [{ env: 'production', isTTY: false }, { env: 'development', isTTY: true }]) {
      expect(buildLoggerOptions(o).serializers.req).toBe(serializeRequestForLog);
    }
  });
});
it('actual Pino error serialization excludes error message, stack, request payload and response headers',async()=>{
 const {default:pino}=await import('pino');
 let line='';
 const logger=pino(buildLoggerOptions({env:'production',isTTY:false}),{write:s=>{line+=s;}});
 const error=new Error('PRIVATE-ERROR');error.code='PRIVATE-CODE';error.stack='PRIVATE-STACK';
 logger.error({err:error,req:{method:'GET',url:'/v1/health?query=PRIVATE-QUERY',headers:{host:'PRIVATE-HOST'}},res:{statusCode:500,headers:{secret:'PRIVATE-HEADER'}}},'Fixed error');
 expect(line).not.toContain('PRIVATE');expect(JSON.parse(line).err).toEqual({name:'Error',code:'UNCLASSIFIED'});expect(JSON.parse(line).res).toEqual({statusCode:500});
});
