import { serializeRequestForLog } from './requestSerializer.js';

// Plain JSON logs everywhere except local development in a real terminal.
// pino-pretty is slow and breaks log aggregation, so it is never used when
// NODE_ENV=production or when stdout is a pipe (e.g. Render, Docker).
export function buildLoggerOptions({
  env = process.env.NODE_ENV,
  isTTY = process.stdout.isTTY,
} = {}) {
  const options = { serializers: { req: serializeRequestForLog } };
  if (env !== 'production' && isTTY === true) {
    options.transport = { target: 'pino-pretty', options: { colorize: true } };
  }
  return options;
}
