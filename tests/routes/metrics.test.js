import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { metricsRoutes, prometheusMetricsRoutes } from '../../src/routes/metrics.js';

describe('metrics routes', () => {
  let app;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('keeps the owner metrics endpoint separate from the scraper endpoint', async () => {
    app = Fastify();
    await app.register(metricsRoutes);
    await app.register(prometheusMetricsRoutes, { token: 'scrape-secret' });

    const ownerResponse = await app.inject({ method: 'GET', url: '/v1/metrics' });
    const unauthenticatedScrape = await app.inject({ method: 'GET', url: '/internal/metrics' });
    const badScrape = await app.inject({
      method: 'GET', url: '/internal/metrics',
      headers: { authorization: 'Bearer wrong-secret' },
    });
    const scrapeResponse = await app.inject({
      method: 'GET', url: '/internal/metrics',
      headers: { authorization: 'Bearer scrape-secret' },
    });

    expect(ownerResponse.statusCode).toBe(200);
    expect(unauthenticatedScrape.statusCode).toBe(401);
    expect(badScrape.statusCode).toBe(401);
    expect(scrapeResponse.statusCode).toBe(200);
    expect(scrapeResponse.headers['content-type']).toContain('text/plain');
  });

  it('does not serve scraper metrics when no credential is configured', async () => {
    app = Fastify();
    await app.register(prometheusMetricsRoutes, { token: '' });

    const response = await app.inject({
      method: 'GET', url: '/internal/metrics',
      headers: { authorization: 'Bearer any-value' },
    });

    expect(response.statusCode).toBe(503);
  });
});
