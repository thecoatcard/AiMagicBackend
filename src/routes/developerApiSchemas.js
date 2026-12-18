const string = { type: 'string' };
const nullableString = { type: ['string', 'null'] };
const boolean = { type: 'boolean' };
const integer = { type: 'integer', minimum: 0 };
const array = items => ({ type: 'array', items });
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', required, properties });
const literal = value => ({ type: 'string', enum: [value] });

const error = object({ error: object({ message: string, type: string, code: nullableString, param: nullableString }) });
const tokenUsage = { prompt_tokens: integer, total_tokens: integer };
const chatUsage = object({ ...tokenUsage, completion_tokens: integer });
const usageStatus = { type: 'string', enum: ['unavailable', 'partial', 'estimated'],
  description: 'When present, numeric usage fields include compatibility defaults or estimates and are not complete measurements.' };
const modelName = { type: 'string', description: 'A public model ID from GET /api/v1/models.' };

function schema(summary, success, body) {
  return {
    tags: ['OpenAI-compatible'],
    security: [{ bearerAuth: [] }],
    summary,
    ...(body && { body }),
    response: { 200: success, default: error, 400: error, 401: error, 403: error, 404: error, 409: error,
      413: error, 415: error, 429: error, 502: error, 503: error },
  };
}

export const modelsSchema = schema('List the models available to this key', object({
  object: literal('list'),
  data: array(object({ id: string, object: literal('model'), created: integer, owned_by: literal('aimagic') })),
}));

const contentPart = {
  anyOf: [
    object({ type: literal('text'), text: string }),
    object({ type: literal('image_url'), image_url: object({ url: string }, ['url']) }),
  ],
};
const message = object({
  role: { type: 'string', enum: ['system', 'developer', 'user', 'assistant'] },
  content: { anyOf: [string, array(contentPart)] },
});
const chunkBase = { id: string, created: integer, model: modelName };
const completion = object({
  ...chunkBase,
  object: literal('chat.completion'),
  choices: array(object({
    index: integer, message: object({ role: literal('assistant'), content: string }), finish_reason: { type: 'string', enum: ['stop', 'length'] },
  })),
  usage: chatUsage,
  aimagic_usage_status: usageStatus,
}, ['id', 'created', 'model', 'object', 'choices', 'usage']);
export const chatSchema = schema('Create a chat completion', {
  description: 'A completion, or an SSE stream of chat.completion.chunk objects terminated by [DONE].',
  content: {
    'application/json': { schema: completion },
    'text/event-stream': { schema: string },
  },
}, object({
  model: modelName,
  messages: { ...array(message), minItems: 1 },
  stream: boolean,
  stream_options: object({ include_usage: boolean }, []),
  temperature: { type: 'number', minimum: 0, maximum: 2 },
  max_tokens: { type: 'integer', minimum: 1 },
  max_completion_tokens: { type: 'integer', minimum: 1 },
  response_format: object({ type: { type: 'string', enum: ['text', 'json_object'] } }),
  n: { type: 'integer', enum: [1] },
  top_p: { type: 'number', description: 'Accepted for compatibility.' },
  stop: { anyOf: [string, array(string), { type: 'null' }], description: 'Accepted for compatibility.' },
}, ['model', 'messages']));

export const embeddingsSchema = schema('Create embeddings for text', object({
  object: literal('list'),
  model: modelName,
  data: array(object({ object: literal('embedding'), index: integer, embedding: array({ type: 'number' }) })),
  usage: object(tokenUsage),
  aimagic_usage_status: usageStatus,
}, ['object', 'model', 'data', 'usage']), object({
  model: modelName,
  input: { anyOf: [string, { ...array(string), minItems: 1, maxItems: 32 }] },
}, ['model', 'input']));
