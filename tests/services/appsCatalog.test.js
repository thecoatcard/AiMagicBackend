import { describe, it, expect, beforeEach, vi } from 'vitest';
import { listApps, _resetAppsCache } from '../../src/services/appsCatalog.js';

const asset = (name, size = 10) => ({ name, size, browser_download_url: `https://example.test/${name}` });
const release = (tag, assets, extra = {}) => ({ tag_name: tag, html_url: `https://example.test/r/${tag}`, published_at: '2026-01-01T00:00:00Z', draft: false, prerelease: false, assets, ...extra });

const fetchFor = (byRepo) => async (url) => {
  const repo = /repos\/([^/]+\/[^/]+)\/releases/.exec(url)[1];
  const body = byRepo[repo];
  if (body === 404) return { ok: false, status: 404 };
  if (body === 500) return { ok: false, status: 500 };
  return { ok: true, status: 200, json: async () => body };
};

describe('listApps', () => {
  it('finds stable installers beyond the first provider page without following link URLs', async () => {
    const requests = [];
    const asset = { name: 'AiMagic-Flow-Setup-1.2.3-x64.exe', browser_download_url: 'https://example.test/fixture.exe' };
    const fetchImpl = vi.fn(async raw => {
      const url = new URL(raw);
      if (!url.pathname.includes('/AiMagic-Flow/')) return { ok: true, json: async () => [] };
      requests.push(url);
      return url.searchParams.get('page') === '2'
        ? { ok: true, json: async () => [{ assets: [asset] }] }
        : { ok: true, headers: new Headers({ link: '<https://example.test/do-not-follow>; rel="next"' }),
            json: async () => Array.from({ length: 50 }, () => ({ prerelease: true, assets: [] })) };
    });
    const flow = (await listApps({ fetchImpl })).find(app => app.id === 'aimagic-flow');
    expect(flow).toMatchObject({ latest: '1.2.3', history_complete: true });
    expect(requests.map(url => url.origin)).toEqual(['https://api.github.com', 'https://api.github.com']);
  });

  it('marks the history incomplete when a repository reaches the page budget', async () => {
    const fetchImpl = vi.fn(async raw => ({
      ok: true,
      json: async () => raw.includes('/AiMagic-Flow/')
        ? Array.from({ length: 50 }, () => ({ assets: [] })) : [],
    }));
    const flow = (await listApps({ fetchImpl })).find(app => app.id === 'aimagic-flow');
    expect(flow).toMatchObject({ available: true, history_complete: false });
    expect(fetchImpl.mock.calls.filter(([url]) => url.includes('/AiMagic-Flow/'))).toHaveLength(4);
  });
  beforeEach(() => _resetAppsCache());

  it('splits one repo into its apps and sorts versions newest first', async () => {
    const items = await listApps({ fetchImpl: fetchFor({
      'thecoatcard/flow-dictation': [
        release('v0.1.31', [asset('Flow.Setup.0.0.27.exe'), asset('Flow-Android-0.1.24.apk'), asset('Flow-Android-0.1.24.apk.sha256')]),
        release('v0.1.30', [asset('Flow.Setup.0.0.26.exe'), asset('Flow-Android-0.1.24.apk')]),
        release('v0.1.9', [asset('Flow.Setup.0.0.10.exe')]),
      ],
      'thecoatcard/AiMagic-Flow': [release('v1.0.1', [asset('AiMagic-Flow-Setup-1.0.1-x64.exe'), asset('latest.yml')])],
      'thecoatcard/interview': 404,
    }) });
    const byId = Object.fromEntries(items.map((a) => [a.id, a]));
    expect(byId['flow-dictation-desktop'].versions.map((v) => v.version)).toEqual(['0.0.27', '0.0.26', '0.0.10']);
    expect(byId['flow-dictation-android'].versions).toHaveLength(1); // same APK on two releases appears once
    expect(byId['flow-dictation-android'].versions[0].sha256_url).toBe('https://example.test/Flow-Android-0.1.24.apk.sha256');
    expect(byId['aimagic-flow'].latest).toBe('1.0.1');
    expect(byId['interview-copilot']).toMatchObject({ versions: [], latest: null, available: true });
  });

  it.each([{ message: 'fixture' }, [null], [{ assets: {} }], [{ assets: [null] }]])(
    'isolates invalid release data without poisoning other repositories (%j)', async malformed => {
      const base = {
        'thecoatcard/AiMagic-Flow': [release('v1.0.1', [asset('AiMagic-Flow-Setup-1.0.1-x64.exe')])],
        'thecoatcard/interview': 404,
      };
      const initial = await listApps({ fetchImpl: fetchFor({ ...base, 'thecoatcard/flow-dictation': malformed }) });
      expect(initial.find(a => a.id === 'aimagic-flow')).toMatchObject({ available: true, latest: '1.0.1' });
      expect(initial.find(a => a.id === 'flow-dictation-desktop')).toMatchObject({
        available: false, latest: null, error: 'Invalid GitHub release data',
      });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_001);
      try {
        const recovered = await listApps({ fetchImpl: fetchFor({
          ...base, 'thecoatcard/flow-dictation': [release('v1.0.0', [asset('Flow.Setup.1.0.0.exe')])],
        }) });
        expect(recovered.find(a => a.id === 'flow-dictation-desktop')).toMatchObject({ available: true, latest: '1.0.0' });
      } finally { clock.mockRestore(); }
    },
  );

  it('serves the last valid release data when a refresh returns malformed JSON shape', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000_000);
    try {
      const base = { 'thecoatcard/interview': 404, 'thecoatcard/flow-dictation': 404 };
      await listApps({ fetchImpl: fetchFor({
        ...base, 'thecoatcard/AiMagic-Flow': [release('v1.0.1', [asset('AiMagic-Flow-Setup-1.0.1-x64.exe')])],
      }) });
      clock.mockReturnValue(10_600_001);
      const apps = await listApps({ fetchImpl: fetchFor({ ...base, 'thecoatcard/AiMagic-Flow': { invalid: true } }) });
      expect(apps.find(a => a.id === 'aimagic-flow')).toMatchObject({ available: true, latest: '1.0.1' });
    } finally { clock.mockRestore(); }
  });

  it('shares each cold repository read across concurrent catalogue requests', async () => {
    const fetchImpl = vi.fn(fetchFor({
      'thecoatcard/AiMagic-Flow': 404, 'thecoatcard/interview': 404, 'thecoatcard/flow-dictation': 404,
    }));
    await Promise.all(Array.from({ length: 10 }, () => listApps({ fetchImpl })));
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('keeps the last known release and backs off transient refresh failures', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000_000);
    const base = { 'thecoatcard/interview': 404, 'thecoatcard/flow-dictation': 404 };
    try {
      await listApps({ fetchImpl: fetchFor({
        ...base, 'thecoatcard/AiMagic-Flow': [release('v1.0.1', [asset('AiMagic-Flow-Setup-1.0.1-x64.exe')])],
      }) });
      clock.mockReturnValue(10_600_001);
      const failed = vi.fn(fetchFor({ ...base, 'thecoatcard/AiMagic-Flow': 500 }));
      await listApps({ fetchImpl: failed });
      const cached = await listApps({ fetchImpl: failed });
      expect(cached.find(a => a.id === 'aimagic-flow')).toMatchObject({ available: true, latest: '1.0.1' });
      expect(failed.mock.calls.filter(([url]) => url.includes('/AiMagic-Flow/'))).toHaveLength(1);
      clock.mockReturnValue(10_630_001);
      const recovery = await listApps({ fetchImpl: fetchFor({
        ...base, 'thecoatcard/AiMagic-Flow': [release('v1.0.2', [asset('AiMagic-Flow-Setup-1.0.2-x64.exe')])],
      }) });
      expect(recovery.find(a => a.id === 'aimagic-flow')).toMatchObject({ latest: '1.0.2' });
    } finally { clock.mockRestore(); }
  });

  it('skips drafts and prereleases, and reports unreachable repos as unavailable', async () => {
    const items = await listApps({ fetchImpl: fetchFor({
      'thecoatcard/AiMagic-Flow': [release('v2.0.0', [asset('AiMagic-Flow-Setup-2.0.0-x64.exe')], { draft: true }), release('v1.0.1', [asset('AiMagic-Flow-Setup-1.0.1-x64.exe')])],
      'thecoatcard/flow-dictation': 500,
      'thecoatcard/interview': 404,
    }) });
    expect(items.find((a) => a.id === 'aimagic-flow').versions.map((v) => v.version)).toEqual(['1.0.1']);
    expect(items.find((a) => a.id === 'flow-dictation-desktop').available).toBe(false);
  });
});
