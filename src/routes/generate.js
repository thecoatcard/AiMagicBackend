import { runGenerate, runEmbed } from '../services/orchestrator.js';
import { hasNativeSignedHistory } from '../services/generationRouting.js';
import { checkUserRateLimit, refundQuota } from '../middleware/rateLimiter.js';
import { checkGenerationEnabled } from '../middleware/systemChecks.js';
import { decrementUserUsage } from '../db/users.js';
import { parseFileToContent } from '../services/fileParsers.js';
import { ALL_SUPPORTED_MODELS, getActiveFallbackModels } from '../redis/modelConfig.js';

const MAX_LEGACY_EMBED_TEXTS = 32;
// The legacy endpoint accepts provider embedding model IDs, not typed gateway aliases.
const LEGACY_EMBED_MODELS = new Set(['gemini-embedding-2-preview', 'gemini-embedding-2', 'gemini-embedding-001']);

async function validateLegacyEmbedModel(request, reply) {
  if (request.body.model !== undefined && !LEGACY_EMBED_MODELS.has(request.body.model)) {
    return reply.code(400).send({ error: 'Unsupported embedding model', code: 'INVALID_MODEL' });
  }
}

// Accepted image MIME types
const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

const FILE_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
  'application/vnd.ms-excel',                                          // .xls
  'text/csv',                                                          // .csv
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/webm',
  'audio/wav',
  'audio/mp3',
  'audio/mpeg',
  'audio/ogg',
  'audio/x-wav',
];

// Shared image schema used by both generate and stream routes
const imagesSchema = {
  type: 'array',
  maxItems: 16,
  items: {
    type: 'object',
    required: ['mimeType'],
    properties: {
      type:     { type: 'string', enum: ['base64', 'url'], default: 'base64' },
      mimeType: { type: 'string', enum: IMAGE_MIME_TYPES },
      data:     { type: 'string', minLength: 1, description: 'Base64-encoded image bytes (required when type is base64)' },
      url:      { type: 'string', minLength: 8, description: 'HTTPS image URL (required when type is url)' },
    },
  },
};

// Shared file schema used by both generate and stream routes
const filesSchema = {
  type: 'array',
  maxItems: 5,
  items: {
    type: 'object',
    required: ['mimeType', 'data'],
    properties: {
      mimeType: { type: 'string', enum: FILE_MIME_TYPES },
      data:     { type: 'string', minLength: 1, description: 'Base64-encoded file bytes' },
      name:     { type: 'string', maxLength: 255, description: 'Original filename (optional, for display)' },
    },
    additionalProperties: false,
  },
};

// Shared conversation history schema used by both generate and stream routes
const historySchema = {
  type: 'array',
  maxItems: 200,
  items: {
    type: 'object',
    required: ['role'],
    properties: {
      role:  { type: 'string', enum: ['user', 'model', 'function'] },
      text:  { type: 'string' },
      parts: { type: 'array', items: { type: 'object' } },
    },
    additionalProperties: false,
  },
};

export { imagesSchema, historySchema, filesSchema };

async function validateLegacyGenerateInput(request, reply) {
  const { prompt, images, files, parts } = request.body;
  if (!prompt && !images?.length && !files?.length && !parts?.length) {
    return reply.code(400).send({ error: 'Either prompt, images, files, or parts must be provided', code: 'BAD_REQUEST' });
  }
  for (const image of images ?? []) {
    const type = image.type ?? 'base64';
    if (type === 'base64' && !image.data) {
      return reply.code(400).send({ error: 'Images of type "base64" must include a "data" field', code: 'BAD_REQUEST' });
    }
    if (type === 'url' && !image.url) {
      return reply.code(400).send({ error: 'Images of type "url" must include a "url" field', code: 'BAD_REQUEST' });
    }
    if (type === 'url' && !image.url.startsWith('https://')) {
      return reply.code(400).send({ error: 'Image URLs must use HTTPS', code: 'BAD_REQUEST' });
    }
  }
}

// Both routes reject unconfigured models before charging. Only post-charge local parsing failures need a credit.
export async function validateGenerationInput(request, reply) {
  const rejected = await validateLegacyGenerateInput(request, reply);
  if (reply.sent) return rejected;
  const { model } = request.body;
  if (!model && hasNativeSignedHistory(request.body.history)) {
    return reply.code(400).send({
      error: 'Native signed history requires an explicit supported model', code: 'SIGNED_HISTORY_MODEL_REQUIRED',
    });
  }
  if (model && !ALL_SUPPORTED_MODELS.includes(model) && !(await getActiveFallbackModels()).includes(model)) {
    return reply.code(400).send({ error: "Model '" + model + "' is not supported", code: 'INVALID_MODEL' });
  }
}

// Only called by the sync handler after checkUserRateLimit accepted the request.
// Privileged requests are counted in Mongo, not in the Redis rate-limit buckets.
function creditLocalGenerateRejection(user) {
  if (!user?.email) return;
  if (user.role === 'admin' || user.role === 'owner') {
    decrementUserUsage(user.email, 1);
    return;
  }
  refundQuota(user.email, 1).catch(() => {});
}

export async function generateRoutes(fastify) {
  fastify.post('/v1/generate', {
    bodyLimit: 20 * 1024 * 1024, // base64 images and files
    preHandler: [checkGenerationEnabled, validateGenerationInput, checkUserRateLimit],
    schema: {
      body: {
        type: 'object',
        // At least one content part is required by the route preHandler.
        properties: {
          prompt:            { type: 'string', minLength: 1 },
          images:            imagesSchema,
          files:             filesSchema,
          model:             { type: 'string' },
          temperature:       { type: 'number', minimum: 0, maximum: 2 },
          maxOutputTokens:   { type: 'integer', minimum: 1 },
          systemInstruction: { type: 'string', minLength: 1, maxLength: 8192 },
          history:           historySchema,
          thinkingBudget:    { type: 'integer', minimum: 0, maximum: 24576 },
          responseModalities: { type: 'array', items: { type: 'string' } },
          speechConfig:       { type: 'object' },
          parts:              { type: 'array', items: { type: 'object' } },
          tools:              { type: 'array', items: { type: 'object' } },
          toolConfig:         { type: 'object' },
        },
      },
    },
  }, async (request, reply) => {
    const { prompt, images, files, model, temperature, maxOutputTokens,
            systemInstruction, history, thinkingBudget, responseModalities, speechConfig, parts, tools, toolConfig } = request.body;
 
    // Parse files (PDF → inline binary part, Excel/CSV → extracted text)
    let parsedFiles;
    if (files?.length) {
      try {
        parsedFiles = files.map(f => parseFileToContent(f));
      } catch (err) {
        creditLocalGenerateRejection(request.user);
        reply.status(400);
        return { error: err.message, code: 'BAD_REQUEST' };
      }
    }
 
    const options = {};
    if (temperature        !== undefined) options.temperature        = temperature;
    if (maxOutputTokens    !== undefined) options.maxOutputTokens    = maxOutputTokens;
    if (images?.length)                   options.images             = images;
    if (parsedFiles?.length)              options.files              = parsedFiles;
    if (systemInstruction)                options.systemInstruction  = systemInstruction;
    if (history?.length)                  options.history            = history;
    if (thinkingBudget     !== undefined) options.thinkingBudget     = thinkingBudget;
    if (responseModalities !== undefined) options.responseModalities = responseModalities;
    if (speechConfig       !== undefined) options.speechConfig       = speechConfig;
    if (parts?.length)                    options.parts              = parts;
    if (tools?.length)                    options.tools              = tools;
    if (toolConfig)                       options.toolConfig         = toolConfig;
 
    const controller = new AbortController();
    const responseStream = reply.raw;
    const onClose = () => {
      if (!responseStream.writableEnded) controller.abort();
    };
    responseStream.once('close', onClose);
    if (responseStream.destroyed) onClose();
    try {
      const result = await runGenerate({
        prompt: prompt ?? '', model, options, userEmail: request.user?.email, signal: controller.signal,
      });
      if (controller.signal.aborted) {
        // A disconnect is not an upstream failure eligible for automatic refund.
        reply.hijack();
        return;
      }
      if (result.error) {
        if (request.user?.email) {
          refundQuota(request.user.email, 1).catch(() => {});
        }
        reply.status(result.httpStatus ?? 500);
      }
      const { httpStatus: _, ...response } = result;
      return response;
    } finally {
      responseStream.removeListener('close', onClose);
    }
  });

  fastify.post('/v1/embeddings', {
    preHandler: [validateLegacyEmbedModel, checkUserRateLimit],
    schema: {
      body: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { 
            anyOf: [
              { type: 'string', minLength: 1 },
              { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: MAX_LEGACY_EMBED_TEXTS }
            ]
          },
          model: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const { text, model } = request.body;
    const result = await runEmbed({ text, model, userEmail: request.user?.email });

    if (result.error) {
      if (request.user?.email) {
        refundQuota(request.user.email, 1).catch(() => {});
      }
      reply.status(result.httpStatus ?? 500);
    }
    const { httpStatus: _, ...response } = result;
    return response;
  });

}
