import { expect, it } from 'vitest';
import { createLegacySseUsageObserver } from '../../src/routes/legacySseUsage.js';

it('accepts a final data event at clean EOF, ignores non-observed counters, and keeps a true zero', () => {
  const observer = createLegacySseUsageObserver();
  observer.push(Buffer.from('data: {"usageMetadata":{"totalTokenCount":5,"promptTokenCount":1}}\n\n'));
  observer.push(Buffer.from('data: {"\\u0075sageMetadata":{"totalTokenCount":0,"promptTokenCount":3.2,"unknown":999}}'));
  expect(observer.latest).toEqual({ totalTokenCount: 5, promptTokenCount: 1 });
  observer.finish();
  expect(observer.latest).toEqual({ totalTokenCount: 0, promptTokenCount: 1 });
});

it('discards an oversized side-band event and resumes at the next true event boundary', () => {
  const observer = createLegacySseUsageObserver();
  observer.push(Buffer.from('data: {"unknown":"' + 'x'.repeat(1024 * 1024)));
  observer.push(Buffer.from('","usageMetadata":{"totalTokenCount":99}}\r'));
  observer.push(Buffer.from('\n\r'));
  observer.push(Buffer.from('\ndata:{"usageMetadata":{"responseTokenCount":5,"totalTokenCount":2147483648}}\r\r'));
  expect(observer.latest).toEqual({ responseTokenCount: 5 });
});

it('ignores fake usage field names outside a complete SSE data event and malformed JSON', () => {
  const observer = createLegacySseUsageObserver();
  observer.push(Buffer.from(': {"usageMetadata":{"totalTokenCount":7}}\n\n'));
  observer.push(Buffer.from('data: {"usageMetadata":{"totalTokenCount":3}\n\n'));
  observer.push(Buffer.from('data: {"content":"usageMetadata","nested":{"usageMetadata":{"totalTokenCount":1}}}\n\n'));
  observer.finish();
  expect(observer.latest).toBeNull();
});
