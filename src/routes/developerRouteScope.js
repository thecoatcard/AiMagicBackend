import { STATUS_CODES } from 'node:http';
import { isDeveloperApiEnabled } from '../developer/runtimeFlags.js';

export function configureDeveloperRouteScope(fastify, surface, { skipPaths = [] } = {}) {
  fastify.setErrorHandler((error, request, reply) => {
    const { code, statusCode } = error;
    if (code === 'SYSTEM_CONFIG_UNAVAILABLE' && statusCode === 503) {
      return reply.header('Retry-After', '5').header('Cache-Control', 'no-store')
        .code(503).send({ error: 'Runtime configuration is temporarily unavailable.', code });
    }
    const invalidRequest = code === 'FST_ERR_VALIDATION' || /^FST_ERR_CTP_/.test(code);
    if (invalidRequest && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({
        error: STATUS_CODES[statusCode],
        code,
        message: 'Invalid ' + surface + ' request',
        statusCode,
      });
    }

    if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({
        error: STATUS_CODES[statusCode],
        code: code || 'REQUEST_FAILED',
      });
    }

    const label = surface[0].toUpperCase() + surface.slice(1);
    request.log.error('[Developer API] ' + label + ' request failed');
    return reply.code(500).send({ error: 'Developer API ' + surface + ' request failed', code: 'INTERNAL_ERROR' });
  });

  // The inherited session hook can log an account lookup error before sending its own response.
  fastify.setChildLoggerFactory((logger, bindings, options) => logger.child(bindings, {
    ...options,
    serializers: { ...options.serializers, err: () => undefined },
  }));
  fastify.addHook('onRoute', route => {
    if (!skipPaths.includes(route.url)) route.config = { ...route.config, developerApiFeature: true };
  });
  fastify.addHook('onRequest', async (request, reply) => {
    if (skipPaths.includes(request.routeOptions.url)) return;
    if (!await isDeveloperApiEnabled()) {
      return reply.code(404).send({ error: 'Not Found', code: 'NOT_FOUND' });
    }
  });
}
