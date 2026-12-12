import { runGenerate, runEmbed } from '../services/orchestrator.js';
import { checkUserRateLimit, refundQuota } from '../middleware/rateLimiter.js';
import { parseFileToContent } from '../services/fileParsers.js';
import { ALL_SUPPORTED_MODELS, getActiveFallbackModels } from '../redis/modelConfig.js';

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

export async function generateRoutes(fastify) {
  fastify.post('/v1/generate', {
    bodyLimit: 20 * 1024 * 1024, // base64 images and files
    preHandler: checkUserRateLimit,
    schema: {
      body: {
        type: 'object',
        // prompt OR images (or both) must be present — enforced in handler
        properties: {
          prompt:            { type: 'string', minLength: 1 },
          images:            imagesSchema,
          files:             filesSchema,
          model:             { type: 'string' },
          temperature:       { type: 'number', minimum: 0, maximum: 2 },
          maxOutputTokens:   { type: 'integer', minimum: 1 },
          systemInstruction: { type: 'string', minLength: 1, maxLength: 32768 },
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
 
    // Validate user-supplied model — accept hard-coded defaults AND admin-configured fallback models
    if (model && !ALL_SUPPORTED_MODELS.includes(model)) {
      const fallbackModels = await getActiveFallbackModels();
      if (!fallbackModels.includes(model)) {
        reply.status(400);
        return { error: `Model '${model}' is not supported`, code: 'INVALID_MODEL' };
      }
    }

    // Must have at least one content part
    if (!prompt && (!images || images.length === 0) && (!files || files.length === 0) && (!parts || parts.length === 0)) {
      reply.status(400);
      return { error: 'Either prompt, images, files, or parts must be provided', code: 'BAD_REQUEST' };
    }
 
    // Validate: base64 images must have data; url images must have url
    if (images) {
      for (const img of images) {
        const t = img.type ?? 'base64';
        if (t === 'base64' && !img.data) {
          reply.status(400);
          return { error: 'Images of type "base64" must include a "data" field', code: 'BAD_REQUEST' };
        }
        if (t === 'url' && !img.url) {
          reply.status(400);
          return { error: 'Images of type "url" must include a "url" field', code: 'BAD_REQUEST' };
        }
        if (t === 'url' && !img.url.startsWith('https://')) {
          reply.status(400);
          return { error: 'Image URLs must use HTTPS', code: 'BAD_REQUEST' };
        }
      }
    }
 
    // Parse files (PDF → inline binary part, Excel/CSV → extracted text)
    let parsedFiles;
    if (files?.length) {
      try {
        parsedFiles = files.map(f => parseFileToContent(f));
      } catch (err) {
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
 
    const result = await runGenerate({ prompt: prompt ?? '', model, options, userEmail: request.user?.email });

    if (result.error) {
      if (request.user?.email) {
        refundQuota(request.user.email, 1).catch(() => {});
      }
      reply.status(result.httpStatus ?? 500);
    }
    const { httpStatus: _, ...response } = result;
    return response;
  });

  fastify.post('/v1/embeddings', {
    preHandler: checkUserRateLimit,
    schema: {
      body: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { 
            anyOf: [
              { type: 'string', minLength: 1 },
              { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 }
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
