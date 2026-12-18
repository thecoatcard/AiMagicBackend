import { beforeEach, describe, expect, it } from 'vitest';
import {
  REJECTED_MODEL_MAX, REJECTED_MODEL_TTL_MS, clearRejectedModels, isRecentlyRejectedModel,
  rememberRejectedModel, selectTextModels,
} from '../../src/gateway/textModelSelection.js';

beforeEach(() => clearRejectedModels());

describe('text model selection', () => {
  const models = ['gemma-4-31b-it', 'gemini-2.5-flash', 'gemma-4-26b-a4b-it'];

  it('drops Gemma models only when instructions or tools are needed', () => {
    expect(selectTextModels(models, { needsInstructionOrTools: false })).toEqual(models);
    expect(selectTextModels(models, { needsInstructionOrTools: true })).toEqual(['gemini-2.5-flash']);
  });

  it('forgets a rejected model after the TTL and bounds the memo size', () => {
    const now = 1_000_000;
    rememberRejectedModel('model-a', now);
    expect(isRecentlyRejectedModel('model-a', now + REJECTED_MODEL_TTL_MS - 1)).toBe(true);
    expect(isRecentlyRejectedModel('model-a', now + REJECTED_MODEL_TTL_MS)).toBe(false);

    for (let i = 0; i < REJECTED_MODEL_MAX + 5; i++) rememberRejectedModel(`m-${i}`, now);
    expect(isRecentlyRejectedModel('m-0', now)).toBe(false);
    expect(isRecentlyRejectedModel(`m-${REJECTED_MODEL_MAX + 4}`, now)).toBe(true);
  });

  it('does not demote a model for an unrelated capability after a feature-scoped rejection', () => {
    rememberRejectedModel('fixture-primary', Date.now(), 'generate/json');
    const models = ['fixture-primary', 'fixture-secondary'];
    expect(selectTextModels(models, { needsInstructionOrTools: false, rejectionScope: 'stream/plain' })).toEqual(models);
    expect(selectTextModels(models, { needsInstructionOrTools: false, rejectionScope: 'generate/json' })).toEqual(['fixture-secondary']);
  });

  it('keeps the list when every model was recently rejected', () => {
    rememberRejectedModel('a');
    rememberRejectedModel('b');
    expect(selectTextModels(['a', 'b'], { needsInstructionOrTools: false })).toEqual(['a', 'b']);
    expect(selectTextModels(['a', 'c'], { needsInstructionOrTools: false })).toEqual(['c']);
  });
});
