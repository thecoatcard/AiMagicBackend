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
