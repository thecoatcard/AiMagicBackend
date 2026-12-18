import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

it('pins monitoring images to release versions and immutable manifest digests', async () => {
  const compose = await readFile(new URL('../../docker-compose.yml', import.meta.url), 'utf8');
  for (const repository of ['prom/prometheus', 'grafana/grafana']) {
    const image = compose.split(/\r?\n/).find(line => line.trim().startsWith('image: ' + repository + ':'));
    expect(image).toBeDefined();
    const ref = image.trim().slice('image: '.length + repository.length + 1);
    expect(ref).toMatch(/^v?\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/);
  }
});

it('uses application readiness both in Compose and direct image launches', async () => {
  const compose = await readFile(new URL('../../docker-compose.yml', import.meta.url), 'utf8');
  const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8');
  expect(compose.split(/\r?\n  redis:/)[0]).toContain('/health/ready');
  expect(dockerfile).toMatch(/HEALTHCHECK[^\r\n]*\\\r?\n\s+CMD \["node", "-e", "[^"\r\n]*\/health\/ready/);
  expect(dockerfile).toContain('USER node');
});
