// Startup gate: the HTTP server listens first, bootstrap runs in the background.
// Until it finishes, /v1/* and /health/ready answer 503. /health stays live.

let ready = false;

export function markReady() {
  ready = true;
}

export function markNotReady() {
  ready = false;
}

export function isReady() {
  return ready;
}

/** Fastify onRequest hook. `check` returns true once the service can serve /v1/*. */
export function createReadinessGate(check) {
  return async function readinessGate(request, reply) {
    if (check() || request.method === 'OPTIONS' || !request.url.startsWith('/v1/')) return;
    return reply
      .code(503)
      .header('Retry-After', '5')
      .header('Cache-Control', 'no-store')
      .send({ code: 'SERVICE_STARTING', error: 'Service is starting. Retry shortly.' });
  };
}
