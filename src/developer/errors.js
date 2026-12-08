export function openaiError(reply, status, { message, type, code = null, param = null }) {
  return reply.code(status).send({ error: { message, type, code, param } });
}

export const ERRORS = Object.freeze({
  invalidRequest: (message = 'Invalid request.', param = null) => ({
    message, type: 'invalid_request_error', param,
  }),
  invalidApiKey: () => ({
    message: 'A valid Developer API key is required.',
    type: 'authentication_error',
    code: 'invalid_api_key',
  }),
  premiumRequired: () => ({
    message: 'This account does not have Developer API access.',
    type: 'permission_error',
    code: 'premium_required',
  }),
  keyRevoked: () => ({
    message: 'This Developer API key has been revoked.',
    type: 'permission_error',
    code: 'key_revoked',
  }),
  modelNotFound: (message = 'The requested model was not found.') => ({
    message, type: 'invalid_request_error', code: 'model_not_found', param: 'model',
  }),
  rateLimitExceeded: () => ({
    message: 'Request rate limit exceeded. Try again later.',
    type: 'rate_limit_error',
    code: 'rate_limit_exceeded',
  }),
  serviceUnavailable: () => ({
    message: 'The API is temporarily unavailable.',
    type: 'api_error',
    code: 'service_unavailable',
  }),
  upstreamError: () => ({
    message: 'The request could not be completed.',
    type: 'api_error',
    code: 'upstream_error',
  }),
});
