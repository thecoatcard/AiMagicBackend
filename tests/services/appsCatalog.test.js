import { describe, it, expect, beforeEach } from 'vitest';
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
