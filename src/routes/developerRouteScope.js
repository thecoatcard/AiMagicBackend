import { STATUS_CODES } from 'node:http';
import { config } from '../config.js';

export function configureDeveloperRouteScope(fastify, surface) {
  fastify.setErrorHandler((error, request, reply) => {
    const { code, statusCode } = error;
    const invalidRequest = code === 'FST_ERR_VALIDATION' || /^FST_ERR_CTP_/.test(code);
    if (invalidRequest && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({
        error: STATUS_CODES[statusCode],
        code,
        message: 'Invalid ' + surface + ' request',
        statusCode,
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
    route.config = { ...route.config, developerApiFeature: true };
  });
  fastify.addHook('onRequest', async (_request, reply) => {
    if (!config.developerApiEnabled) {
      return reply.code(404).send({ error: 'Not Found', code: 'NOT_FOUND' });
    }
  });
}
