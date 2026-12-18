import { CONTRACT_CAPS, decodedBase64Bytes, IMAGE_MIME_TYPES, parseGenerateInput } from '../gateway/requestContract.js';
import { DEVELOPER_MODELS } from './models.js';

const TOOL_FIELDS = ['tools', 'functions', 'tool_choice', 'function_call', 'parallel_tool_calls'];
const UNSUPPORTED_CHAT_FIELDS = [...TOOL_FIELDS, 'logprobs', 'top_logprobs'];
const TOKEN_LIMIT_FIELDS = ['max_tokens', 'max_completion_tokens'];
const MAX_EMBED_INPUTS = DEVELOPER_MODELS['aimagic-embed'].contract.max_inputs;

function invalidRequest(param, message) {
  return { error: { status: 400, param, message } };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseImage(url) {
  if (typeof url !== 'string') return null;
  const match = /^data:([^;,]+);base64,(\S+)$/.exec(url);
  if (!match || match[0] !== url) return null;
  const [, mimeType, data] = match;
  if (!IMAGE_MIME_TYPES.includes(mimeType)) return null;
  const bytes = decodedBase64Bytes(data);
  return bytes > 0 && bytes <= CONTRACT_CAPS.attachmentBytes ? { mimeType, data } : null;
}

function parseMessageContent(content, allowImages) {
  if (hasText(content)) return { text: content, images: [] };
  if (!Array.isArray(content)) return null;
  const textParts = [];
  const images = [];
  for (const part of content) {
    if (!isObject(part)) return null;
    if (part.type === 'text' && typeof part.text === 'string') {
      textParts.push(part.text);
      continue;
    }
    if (part.type !== 'image_url' || !allowImages) return null;
    const image = parseImage(part.image_url?.url);
    if (!image) return null;
    images.push(image);
  }
  const text = textParts.join('');
  return hasText(text) ? { text, images } : null;
}

function parseMessages(messages) {
  if (!Array.isArray(messages)) return null;
  const lastUser = messages.findLastIndex(message => message?.role === 'user');
  if (lastUser < 0) return null;
  const instructions = [];
  const history = [];
  const input = {};
  for (const [index, message] of messages.entries()) {
    if (!isObject(message) || Object.hasOwn(message, 'tool_calls') || Object.hasOwn(message, 'function_call')) return null;
    const { role, content } = message;
    const currentTurn = index === lastUser;
    const parsed = parseMessageContent(content, currentTurn);
    if (!parsed) return null;
    const { text, images } = parsed;
    if (currentTurn) {
      input.text = text;
      if (images.length > 0) input.images = images;
    } else if (role === 'system' || role === 'developer') {
      instructions.push(text);
    } else if (index < lastUser && (role === 'user' || role === 'assistant')) {
      history.push({ role: role === 'assistant' ? 'model' : 'user', text });
    } else {
      return null;
    }
  }
  if (instructions.length > 0) input.systemInstruction = instructions.join('\n\n');
  if (history.length > 0) input.history = history;
  return input;
}

/** Translate a Chat Completions body for a public developer model alias. */
export function chatRequestToGateway(body, { model } = {}) {
  if (!isObject(body)) return invalidRequest(null, 'A request object is required.');
  const contract = typeof model === 'string' && Object.hasOwn(DEVELOPER_MODELS, model)
    ? DEVELOPER_MODELS[model].contract
    : null;
  if (!contract?.max_output_tokens) return invalidRequest('model', 'A chat model is required.');

  for (const field of UNSUPPORTED_CHAT_FIELDS) {
    if (Object.hasOwn(body, field)) return invalidRequest(field, 'This option is not supported.');
  }
  if (Object.hasOwn(body, 'n') && body.n !== 1) {
    return invalidRequest('n', 'Only one choice is supported.');
  }
  for (const field of TOKEN_LIMIT_FIELDS) {
    if (Object.hasOwn(body, field) && (!Number.isSafeInteger(body[field]) || body[field] < 1)) {
      return invalidRequest(field, 'The token limit must be a positive integer.');
    }
  }
  if (Object.hasOwn(body, 'temperature') &&
      (!Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > CONTRACT_CAPS.temperatureMax)) {
    return invalidRequest('temperature', 'Temperature is outside the supported range.');
  }

  const format = body.response_format?.type;
  if (Object.hasOwn(body, 'response_format') &&
      (!isObject(body.response_format) || (format !== 'text' && format !== 'json_object'))) {
    return invalidRequest('response_format', 'Only text and JSON object responses are supported.');
  }

  // top_p and stop have no equivalent in the gateway options.
  const input = parseMessages(body.messages);
  if (input) {
    if (Object.hasOwn(body, 'temperature')) input.temperature = body.temperature;
    if (format === 'json_object') input.responseFormat = 'json';
    const parsedInput = parseGenerateInput(input);
    if (parsedInput) {
      const requested = body.max_completion_tokens ?? body.max_tokens ?? contract.max_output_tokens;
      return { input: parsedInput, maxOutputTokens: Math.min(requested, contract.max_output_tokens) };
    }
  }
  return invalidRequest('messages', 'Use supported message roles with text in the last user message. Only that message can include images as base64 data URLs.');
}

export function embeddingsRequestToGateway(body) {
  const raw = isObject(body) ? body.input : undefined;
  const texts = typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(texts) || texts.length === 0 || texts.length > MAX_EMBED_INPUTS ||
      !Array.from(texts).every(hasText)) {
    return invalidRequest('input', 'Provide a nonblank string or a batch of nonblank strings within the model input limit.');
  }
  return { input: { texts: [...texts] } };
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Keep OpenAI-compatible numeric fields, but distinguish compatibility zeros
// from actual measurements. Missing totals can be derived from complete components.
export function tokenUsageStatus(usage, { embeddings = false } = {}) {
  const input = tokenCount(usage?.input_tokens);
  const output = embeddings ? null : tokenCount(usage?.output_tokens);
  const total = tokenCount(usage?.total_tokens);
  if (input === null && output === null && total === null) return { aimagic_usage_status: 'unavailable' };
  if (input === null || (!embeddings && output === null)) return { aimagic_usage_status: 'partial' };
  if (usage?.source === 'estimated') return { aimagic_usage_status: 'estimated' };
  return {};
}

export function chatUsage(usage) {
  const prompt_tokens = tokenCount(usage?.input_tokens) ?? 0;
  const completion_tokens = tokenCount(usage?.output_tokens) ?? 0;
  return { prompt_tokens, completion_tokens, total_tokens: tokenCount(usage?.total_tokens) ?? prompt_tokens + completion_tokens };
}

export function gatewayResultToChatCompletion(result, { model, created }) {
  const { requestId, value, usage } = result;
  return {
    id: 'chatcmpl-' + requestId,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: value },
      finish_reason: result.finishReason === 'MAX_TOKENS' ? 'length' : 'stop' }],
    usage: chatUsage(usage),
    ...tokenUsageStatus(usage),
  };
}

export function gatewayResultToEmbeddings(result, { model }) {
  const { value, usage } = result;
  const prompt_tokens = tokenCount(usage?.input_tokens) ?? 0;
  return {
    object: 'list',
    data: value.embeddings.map((embedding, index) => ({ object: 'embedding', index, embedding })),
    model,
    usage: { prompt_tokens, total_tokens: tokenCount(usage?.total_tokens) ?? prompt_tokens },
    ...tokenUsageStatus(usage, { embeddings: true }),
  };
}

export function chatChunk({ id, created, model, delta = {}, finishReason = null }) {
  const { role, content } = delta;
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{
      index: 0,
      delta: {
        ...(role === 'assistant' && { role }),
        ...(typeof content === 'string' && { content }),
      },
      finish_reason: finishReason,
    }],
  };
}
