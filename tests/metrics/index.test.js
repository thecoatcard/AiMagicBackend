import { describe, it, expect, vi } from 'vitest';

vi.mock('prom-client', () => {
  class MockCounter {
    constructor(opts) { this.name = opts.name; }
    inc() {}
  }
  class MockHistogram {
    constructor(opts) {
      this.name = opts.name;
      for (const registry of opts.registers ?? []) registry.registerMetric(this);
    }
    observe() {}
  }
  class MockGauge {
    constructor(opts) { this.name = opts.name; }
    set() {}
  }
  class MockRegistry {
    entries = [];
    registerMetric(metric) { this.entries.push(metric); }
    getMetricsAsJSON() { return Promise.resolve(this.entries.map(({ name }) => ({ name }))); }
  }
  return {
    Registry: MockRegistry,
    Counter: MockCounter,
    Histogram: MockHistogram,
    Gauge: MockGauge,
    collectDefaultMetrics: vi.fn(),
  };
});

import {
  registry, requestsTotal, requestDuration, retriesTotal,
  keyCooldownsTotal, model503Total, modelTimeoutsTotal,
  activeKeysGauge, cooldownKeysGauge, queueSizeGauge,
  workerActiveGauge, queueWaitDuration,
} from '../../src/metrics/index.js';

describe('metrics', () => {
  it('should export registry', () => {
    expect(registry).toBeDefined();
  });

  it('should export requestsTotal counter', () => {
    expect(requestsTotal).toBeDefined();
    expect(requestsTotal.name).toBe('gemini_requests_total');
  });

  it('should export requestDuration histogram', () => {
    expect(requestDuration).toBeDefined();
    expect(requestDuration.name).toBe('gemini_request_duration_ms');
  });

  it('should export activeKeysGauge', () => {
    expect(activeKeysGauge).toBeDefined();
  });

  it('should export queueSizeGauge', () => {
    expect(queueSizeGauge).toBeDefined();
  });

  it('should export all metric instances without error', () => {
    expect(retriesTotal).toBeDefined();
    expect(keyCooldownsTotal).toBeDefined();
    expect(model503Total).toBeDefined();
    expect(modelTimeoutsTotal).toBeDefined();
    expect(cooldownKeysGauge).toBeDefined();
    expect(workerActiveGauge).toBeDefined();
    expect(queueWaitDuration).toBeDefined();
  });

  it('does not publish an unimplemented whole-batch completion metric', async () => {
    const names = (await registry.getMetricsAsJSON()).map(metric => metric.name);
    expect(names).toContain('gemini_queue_wait_ms');
    expect(names).not.toContain('gemini_batch_completion_ms');
  });
});
