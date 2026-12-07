import { GATEWAY_CAPABILITY_PROFILES } from '../gateway/capabilityPolicy.js';

const { api_chat: chat, api_embed: embed } = GATEWAY_CAPABILITY_PROFILES.api;

// Estimate the stream context from its text, history and system prompt byte
// caps, using the gateway quota estimate of three UTF-8 bytes per text token.
// Each operation enforces its own byte limits, including separate image limits.
const streamContextTokens = Math.ceil(
  (chat.maxInputBytes + chat.context.maxHistoryBytes + chat.context.maxSystemBytes) / 3,
);

export const DEVELOPER_MODELS = Object.freeze({
  'aimagic-fast': Object.freeze({
    operations: Object.freeze({ chat: 'api_chat', generate: 'api_generate' }),
    gatewayModel: chat.models[0],
    contract: Object.freeze({
      context_tokens: streamContextTokens,
      max_output_tokens: chat.maxOutputTokens,
      input: Object.freeze(['text', 'image']),
      streaming: true,
    }),
  }),
  'aimagic-embed': Object.freeze({
    operations: Object.freeze({ embeddings: 'api_embed' }),
    gatewayModel: embed.models[0],
    contract: Object.freeze({ dimensions: embed.embed.dimensions, max_inputs: embed.embed.maxTexts }),
  }),
});

export function resolveDeveloperModel(alias, kind) {
  if (typeof alias !== 'string' || typeof kind !== 'string' || !Object.hasOwn(DEVELOPER_MODELS, alias)) return null;
  const { operations, gatewayModel } = DEVELOPER_MODELS[alias];
  if (!Object.hasOwn(operations, kind)) return null;
  return { operation: operations[kind], gatewayModel };
}
