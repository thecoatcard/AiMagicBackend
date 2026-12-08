import { redactDeveloperKey } from './requestSerializer.js';

export function safeNotFoundHandler(request, reply) {
  const { method, url } = request.raw;
  const message = `Route ${method}:${redactDeveloperKey(url)} not found`;
  request.log.info(message);
  return reply.code(404).send({ message, error: 'Not Found', statusCode: 404 });
}

// These router errors bypass the Fastify request lifecycle.
function sendRouterError(response, statusCode, code, message) {
  const body = JSON.stringify({ error: 'Bad Request', code, message, statusCode });
  response.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  response.end(body);
}

export const safeRouterErrors = {
  onBadUrl(path, _request, response) {
    sendRouterError(response, 400, 'FST_ERR_BAD_URL', `'${redactDeveloperKey(path)}' is not a valid url component`);
  },
  onMaxParamLength(path, _request, response) {
    sendRouterError(response, 414, 'FST_ERR_MAX_PARAM_LENGTH', `'${redactDeveloperKey(path)}' is exceeding the max param length`);
  },
};
