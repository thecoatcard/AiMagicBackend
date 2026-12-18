import { describe, expect, it } from 'vitest';
import {
  chatChunk,
  chatRequestToGateway,
  embeddingsRequestToGateway,
  gatewayResultToChatCompletion,
  gatewayResultToEmbeddings,
} from '../../src/developer/translate.js';
import { DEVELOPER_MODELS } from '../../src/developer/models.js';
import { buildProviderOptions } from '../../src/gateway/geminiRequestOptions.js';
import { parseGenerateInput } from '../../src/gateway/requestContract.js';

const chatModel = 'aimagic-fast';
const embedModel = 'aimagic-embed';
const maxOutputTokens = DEVELOPER_MODELS[chatModel].contract.max_output_tokens;
const maxInputs = DEVELOPER_MODELS[embedModel].contract.max_inputs;
const prompt = { role: 'user', content: 'Start here' };
const imagePart = url => ({ type: 'image_url', image_url: { url } });
const inlineImage = imagePart('data:image/png;base64,AA==');
const textPart = text => ({ type: 'text', text });
const translateChat = body => chatRequestToGateway({ messages: [prompt], ...body }, { model: chatModel });

function expectBadRequest(result, param) {
  expect(result).toEqual({ error: { status: 400, param, message: expect.any(String) } });
}

describe('OpenAI chat request translation', () => {
  it('uses the public model cap and makes the latest user message the prompt', () => {
    expect(translateChat()).toEqual({ input: { text: 'Start here' }, maxOutputTokens });
  });

  it('combines instructions, preserves earlier conversation order, and translates assistant roles', () => {
    const { input } = translateChat({
      messages: [
        { role: 'system', content: 'Use plain language.' },
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: [textPart('Hi'), textPart(' there')] },
        { role: 'developer', content: [textPart('Keep it brief.')] },
        { role: 'user', content: 'What is AiMagic?' },
      ],
    });
    expect(input).toEqual({
      text: 'What is AiMagic?',
      systemInstruction: 'Use plain language.\n\nKeep it brief.',
      history: [{ role: 'user', text: 'Hello' }, { role: 'model', text: 'Hi there' }],
    });
    expect(parseGenerateInput(input)).toEqual(input);
  });

  it('maps inline image data and text parts to typed gateway input', () => {
    const { input } = translateChat({
      messages: [{ role: 'user', content: [textPart('Describe '), inlineImage, textPart('this.')] }],
    });
    expect(input).toEqual({ text: 'Describe this.', images: [{ mimeType: 'image/png', data: 'AA==' }] });
    expect(parseGenerateInput(input)).toEqual(input);
  });

  it.each([
    'https://example.test/private.png?token=example-secret',
    'http://example.test/private.png',
    'data:image/svg+xml;base64,AA==',
    'data:image/png;base64,A===',
    'data:image/png;base64,ABC\n',
    'data:image/png;base64,',
    'data:image/png;charset=utf-8;base64,AA==',
  ])('rejects unsupported or malformed image URLs without reflecting them (%s)', url => {
    const result = translateChat({ messages: [{ role: 'user', content: [textPart('Look'), imagePart(url)] }] });
    expectBadRequest(result, 'messages');
    expect(JSON.stringify(result)).not.toContain(url);
  });

  it.each([
    null,
    [],
    [null],
    [{ role: 'assistant', content: 'No user' }],
    [prompt, { role: 'assistant', content: 'Trailing turn' }],
    [{ role: 'user', content: [inlineImage] }],
    [{ role: 'user', content: [textPart('Old'), inlineImage] }, prompt],
    [{ role: 'user', content: [textPart('  ')] }],
    [{ role: 'user', content: [{ type: 'file' }] }],
    [{ role: 'assistant', content: 'Text', tool_calls: [] }, prompt],
    [{ role: 'tool', content: 'Tool output' }, prompt],
  ].map(messages => [messages]))('rejects message shapes the gateway cannot represent (%j)', messages => {
    expectBadRequest(translateChat({ messages }), 'messages');
  });

  it.each([
    ['tools', []],
    ['functions', []],
    ['tool_choice', 'none'],
    ['function_call', 'none'],
    ['parallel_tool_calls', false],
    ['logprobs', true],
    ['top_logprobs', 2],
    ['n', 2],
  ])('rejects the unsupported %s field by name', (param, value) => {
    expectBadRequest(translateChat({ [param]: value }), param);
  });

  it.each(['max_tokens', 'max_completion_tokens'])('takes a valid %s and caps it at the model profile', param => {
    expect(translateChat({ [param]: 37 }).maxOutputTokens).toBe(37);
    expect(translateChat({ [param]: maxOutputTokens + 1 }).maxOutputTokens).toBe(maxOutputTokens);
    for (const value of [0, -1, 1.5, '42', null]) {
      expectBadRequest(translateChat({ [param]: value }), param);
    }
  });

  it('prefers max_completion_tokens when both token fields are valid', () => {
    expect(translateChat({ max_tokens: 10, max_completion_tokens: 20 }).maxOutputTokens).toBe(20);
  });

  it('maps supported options and skips top_p and stop', () => {
    const { input, maxOutputTokens: limit } = translateChat({
      n: 1,
      temperature: 0,
      response_format: { type: 'json_object' },
      top_p: 0.75,
      stop: ['END'],
    });
    expect(input).toEqual({ text: 'Start here', temperature: 0, responseFormat: 'json' });
    expect(buildProviderOptions({ maxOutputTokens: limit, request: input })).toEqual({
      maxOutputTokens: limit,
      temperature: 0,
      generationConfig: { responseMimeType: 'application/json' },
    });
    expect(translateChat({ response_format: { type: 'text' } }).input).toEqual({ text: 'Start here' });
    expectBadRequest(translateChat({ response_format: { type: 'json_schema' } }), 'response_format');
    expectBadRequest(translateChat({ temperature: 3 }), 'temperature');
  });
});

describe('OpenAI embeddings request translation', () => {
  it('normalizes a single string or preserves the order of a batch up to the profile cap', () => {
    expect(embeddingsRequestToGateway({ input: 'one' })).toEqual({ input: { texts: ['one'] } });
    const texts = Array.from({ length: maxInputs }, (_, index) => 'text ' + index);
    expect(embeddingsRequestToGateway({ input: texts })).toEqual({ input: { texts } });
    expectBadRequest(embeddingsRequestToGateway({ input: [...texts, 'extra'] }), 'input');
  });

  it.each([null, '', [' '], [], [42], [[1, 2]], ['first', 2]].map(input => [input]))('rejects invalid embedding input (%j)', input => {
    expectBadRequest(embeddingsRequestToGateway({ input }), 'input');
  });
});

describe('OpenAI response translation', () => {
  const providerModel = 'private-provider-model';
  const created = 100;
  const requestId = 'example-request-id';
  const metadata = { model: providerModel };
  const usage = { input_tokens: 2, output_tokens: 3, total_tokens: 6, source: 'observed', model: providerModel };

  it('reports only the public chat alias and OpenAI usage fields', () => {
    const result = gatewayResultToChatCompletion({ requestId, value: 'Reply', metadata, usage }, {
      model: chatModel, created,
    });
    expect(result).toEqual({
      id: 'chatcmpl-' + requestId,
      object: 'chat.completion',
      created,
      model: chatModel,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Reply' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 6 },
    });
    expect(JSON.stringify(result)).not.toContain(providerModel);
  });

  it('reports embeddings in order and keeps only the public alias and embedding usage fields', () => {
    const result = gatewayResultToEmbeddings({
      value: { embeddings: [[1, 0], [0, 1]], providerModel }, metadata, usage,
    }, { model: embedModel });
    expect(result).toEqual({
      object: 'list',
      data: [
        { object: 'embedding', index: 0, embedding: [1, 0] },
        { object: 'embedding', index: 1, embedding: [0, 1] },
      ],
      model: embedModel,
      usage: { prompt_tokens: 2, total_tokens: 6 },
    });
    expect(JSON.stringify(result)).not.toContain(providerModel);
  });

  it('labels partial or unavailable accounting while preserving compatible numeric fields', () => {
    expect(gatewayResultToChatCompletion({ requestId, value: 'Reply', usage: { output_tokens: 3 } }, {
      model: chatModel, created,
    })).toMatchObject({ usage: { prompt_tokens: 0, completion_tokens: 3, total_tokens: 3 }, aimagic_usage_status: 'partial' });
    expect(gatewayResultToEmbeddings({ value: { embeddings: [[1]] } }, {
      model: embedModel,
    })).toMatchObject({ usage: { prompt_tokens: 0, total_tokens: 0 }, aimagic_usage_status: 'unavailable' });
  });

  it('distinguishes an observed zero from an estimated or invalid count', () => {
    const base = { requestId, value: 'Reply' };
    const format = u => gatewayResultToChatCompletion({ ...base, usage: u }, { model: chatModel, created });
    const measured = format({ input_tokens: 0, output_tokens: 0, source: 'observed' });
    expect(measured.usage).toEqual({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    expect(measured).not.toHaveProperty('aimagic_usage_status');
    expect(format({ input_tokens: 0, output_tokens: 0, source: 'estimated' }).aimagic_usage_status).toBe('estimated');
    expect(format({ input_tokens: -1, output_tokens: '0' }).aimagic_usage_status).toBe('unavailable');
  });

  it('builds start, content, and final chunks with the public id and alias', () => {
    const id = 'chatcmpl-' + requestId;
    const settings = { id, model: chatModel, created };
    const start = chatChunk({ ...settings, delta: { role: 'assistant', content: '', model: providerModel } });
    expect(start).toEqual({
      ...settings,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    });
    expect(chatChunk({ ...settings, delta: { content: 'Reply' } }).choices)
      .toEqual([{ index: 0, delta: { content: 'Reply' }, finish_reason: null }]);
    expect(chatChunk({ ...settings, delta: {}, finishReason: 'stop' }).choices)
      .toEqual([{ index: 0, delta: {}, finish_reason: 'stop' }]);
    expect(JSON.stringify(start)).not.toContain(providerModel);
  });
});
