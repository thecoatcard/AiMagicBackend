import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildTestServer, makeToken, makeOwnerToken } from './helpers/setup.js';
import { Readable } from 'node:stream';

let app;

beforeAll(async () => { app = await buildTestServer(); });
afterAll(async () => { await app.close(); });

// ═══════════════════════════════════════════════════════════════════════════════
// 6. TOOLS — list and single tool response shapes
// ═══════════════════════════════════════════════════════════════════════════════
describe('Tools Integration', () => {
  const token = makeToken();
  const headers = { authorization: `Bearer ${token}` };

  describe('GET /v1/tools', () => {
    it('returns the paginated tool collection', async () => {
      const res = await app.inject({ method: 'GET', url: '/v1/tools', headers });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.total).toBe(1);
      expect(Array.isArray(body.items)).toBe(true);
      if (body.items.length > 0) {
        const tool = body.items[0];
        expect(tool).toHaveProperty('id');
        expect(tool).toHaveProperty('name');
        expect(tool).toHaveProperty('description');
        expect(tool).toHaveProperty('is_active');
        expect(tool).toHaveProperty('download_count');
      }
    });

    it('should accept query params: limit, skip, tag', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/tools?limit=10&skip=0&tag=ai',
        headers,
      });
      expect(res.statusCode).toBe(200);
    });
  });

  it('redirects to the configured external tool', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/tools/tool-1/download', headers });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('https://example.com/tool');
  });

  it('keeps the redirect usable when counting fails and logs no storage details', async () => {
    const { incrementDownloadCount } = await import('../../src/db/tools.js');
    incrementDownloadCount.mockRejectedValueOnce(new Error('private fixture database details'));
    const log = vi.spyOn(app.log, 'warn').mockImplementation(() => {});
    try {
      const response = await app.inject({ method: 'GET', url: '/v1/tools/tool-1/download', headers });
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe('https://example.com/tool');
      expect(log).toHaveBeenCalledWith(
        { code: 'TOOL_DOWNLOAD_COUNTER_UNCONFIRMED', toolId: 'tool-1' },
        '[tools] failed to increment download count',
      );
    } finally { log.mockRestore(); }
  });

  it('counts a completed archive response but not a missing archive', async () => {
    const { getTool, incrementDownloadCount } = await import('../../src/db/tools.js');
    const { getToolsBucket } = await import('../../src/db/gridfs.js');
    const tool = { id: 'fixture-archive', name: 'fixture', is_active: true, type: 'zip',
      file_id: '507f1f77bcf86cd799439011', file_name: 'fixture.zip' };
    incrementDownloadCount.mockClear();
    getTool.mockResolvedValueOnce(tool);
    getToolsBucket.mockResolvedValueOnce({ openDownloadStream: () => Readable.from([Buffer.from('fixture')]) });
    const download = await app.inject({ method: 'GET', url: '/v1/tools/fixture-archive/download', headers });
    expect(download.statusCode).toBe(200);
    expect(incrementDownloadCount).toHaveBeenCalledExactlyOnceWith('fixture-archive', 'archive');

    getTool.mockResolvedValueOnce(tool);
    getToolsBucket.mockResolvedValueOnce({ openDownloadStream: () => { throw new Error('fixture missing'); } });
    const missing = await app.inject({ method: 'GET', url: '/v1/tools/fixture-archive/download', headers });
    expect(missing.statusCode).toBe(404);
    expect(incrementDownloadCount).toHaveBeenCalledOnce();
  });

  it('records a delivered external response as redirect intent, not archive delivery', async () => {
    const { incrementDownloadCount } = await import('../../src/db/tools.js');
    incrementDownloadCount.mockClear();
    const result = await app.inject({ method: 'GET', url: '/v1/tools/tool-1/download', headers });
    expect(result.statusCode).toBe(302);
    expect(incrementDownloadCount).toHaveBeenCalledExactlyOnceWith('tool-1', 'redirect');
  });

  it('keeps lookup outages distinct from missing tools in the HTTP response', async () => {
    const { getTool } = await import('../../src/db/tools.js');
    getTool.mockRejectedValueOnce(Object.assign(new Error('Temporary storage outage'), {
      statusCode: 503, code: 'TOOL_STORAGE_UNAVAILABLE',
    }));
    const response = await app.inject({ method: 'GET', url: '/v1/tools/tool-1', headers });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe('TOOL_STORAGE_UNAVAILABLE');
  });

  it('returns 409 when an owner rename conflicts with an existing name', async () => {
    const { updateTool } = await import('../../src/db/tools.js');
    updateTool.mockRejectedValueOnce(Object.assign(new Error('Duplicate tool name'), {
      statusCode: 409, code: 'DUPLICATE_NAME',
    }));
    const response = await app.inject({
      method: 'PATCH', url: '/v1/admin/tools/tool-1',
      headers: { authorization: 'Bearer ' + makeOwnerToken() }, payload: { name: 'fixture' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('DUPLICATE_NAME');
  });

  describe('GET /v1/tools/:id', () => {
    it('should return a single tool object', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/tools/tool-1',
        headers,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toHaveProperty('id');
      expect(body).toHaveProperty('name');
      expect(body).toHaveProperty('description');
      expect(body).toHaveProperty('type');
      expect(body).toHaveProperty('is_active');
    });
  });
});
