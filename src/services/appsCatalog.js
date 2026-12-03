// Release catalog for the downloadable apps. Each app is one asset pattern on a public GitHub repo's releases.
// Versions come from the asset file name, so one repo can carry several apps (Flow Dictation: Windows and Android).

export const APPS = [
  {
    id: 'aimagic-flow',
    name: 'AiMagic Flow',
    description: 'Voice dictation, chat and quick answers for Windows.',
    platform: 'windows',
    repo: 'thecoatcard/AiMagic-Flow',
    asset: /^AiMagic-Flow-Setup-(\d+\.\d+\.\d+)-x64\.exe$/,
  },
  {
    id: 'flow-dictation-desktop',
    name: 'Flow Dictation',
    description: 'Push-to-talk dictation for Windows.',
    platform: 'windows',
    repo: 'thecoatcard/flow-dictation',
    asset: /^Flow\.Setup\.(\d+\.\d+\.\d+)\.exe$/,
  },
  {
    id: 'flow-dictation-android',
    name: 'Flow Dictation',
    description: 'Push-to-talk dictation for Android (sideload APK).',
    platform: 'android',
    repo: 'thecoatcard/flow-dictation',
    asset: /^Flow-Android-(\d+\.\d+\.\d+)\.apk$/,
  },
  {
    id: 'interview-copilot',
    name: 'Interview Copilot',
    description: 'Interview practice copilot for Windows.',
    platform: 'windows',
    repo: 'thecoatcard/interview',
    asset: /^Interview-Copilot-Setup-(\d+\.\d+\.\d+)-x64\.exe$/,
  },
];

const TTL_MS = 10 * 60 * 1000;
const cache = new Map(); // repo -> { at, releases }

const cmp = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return 0;
};

async function fetchReleases(repo, { fetchImpl = fetch, token = process.env.GITHUB_TOKEN } = {}) {
  const hit = cache.get(repo);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.releases;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases?per_page=50`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'aimagic-backend', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404) { cache.set(repo, { at: Date.now(), releases: [] }); return []; } // repo has no releases yet
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    const releases = await res.json();
    cache.set(repo, { at: Date.now(), releases });
    return releases;
  } catch (err) {
    if (hit) return hit.releases; // stale beats nothing
    throw err;
  }
}

/** Every app with all of its published versions, newest first. A repo that cannot be reached yields an empty list for its apps. */
export async function listApps(opts = {}) {
  const failures = new Map();
  const repos = [...new Set(APPS.map((a) => a.repo))];
  const loaded = new Map(await Promise.all(repos.map(async (r) => {
    try { return [r, await fetchReleases(r, opts)]; } catch (err) { failures.set(r, err?.message ?? String(err)); return [r, null]; }
  })));
  return APPS.map(({ asset, repo, ...app }) => {
    const releases = loaded.get(repo);
    const byVersion = new Map();
    for (const rel of releases ?? []) {
      if (rel.draft || rel.prerelease) continue;
      for (const a of rel.assets ?? []) {
        const m = asset.exec(a.name);
        if (!m || byVersion.has(m[1])) continue; // the same asset can ride along on several releases
        const sha = (rel.assets ?? []).find((s) => s.name === `${a.name}.sha256`);
        byVersion.set(m[1], {
          version: m[1],
          published_at: rel.published_at,
          notes_url: rel.html_url,
          file_name: a.name,
          size: a.size,
          url: a.browser_download_url,
          sha256_url: sha?.browser_download_url ?? null,
        });
      }
    }
    const versions = [...byVersion.values()].sort((a, b) => cmp(a.version, b.version));
    return { ...app, repo, latest: versions[0]?.version ?? null, versions, available: releases !== null, error: failures.get(repo) ?? null };
  });
}

export const _resetAppsCache = () => cache.clear();
