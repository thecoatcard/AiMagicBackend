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
const RELEASES_PER_PAGE = 50;
const MAX_RELEASE_PAGES = 4;
const cache = new Map(); // repo -> { at, releases }
const inFlight = new Map();
const failed = new Map();
const RETRY_COOLDOWN_MS = 30_000;

const cmp = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return 0;
};

function validReleaseList(value) {
  return Array.isArray(value) && value.every(release => {
    if (!release || typeof release !== 'object' || Array.isArray(release)) return false;
    const assets = release.assets ?? [];
    return Array.isArray(assets) && assets.every(asset =>
      asset && typeof asset === 'object' && !Array.isArray(asset) &&
      typeof asset.name === 'string' && typeof asset.browser_download_url === 'string');
  });
}

async function requestReleases(repo, { fetchImpl = fetch, token = process.env.GITHUB_TOKEN } = {}) {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'aimagic-backend',
    ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const signal = AbortSignal.timeout(8_000);
  const releases = [];
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const url = `https://api.github.com/repos/${repo}/releases?per_page=${RELEASES_PER_PAGE}${page === 1 ? '' : '&page=' + page}`;
    const res = await fetchImpl(url, { headers, signal });
    if (res.status === 404 && page === 1) return { releases: [], historyComplete: false };
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    const batch = await res.json();
    if (!validReleaseList(batch) || batch.length > RELEASES_PER_PAGE) throw new Error('Invalid GitHub release data');
    releases.push(...batch);
    // Use the header only as a continuation hint; never fetch a provider-supplied URL.
    const hasNext = /rel="next"/i.test(res.headers?.get?.('link') ?? '');
    if (!hasNext && batch.length < RELEASES_PER_PAGE) return { releases, historyComplete: true };
  }
  return { releases, historyComplete: false };
}

async function fetchReleases(repo, options) {
  const now = Date.now();
  const hit = cache.get(repo);
  if (hit && now - hit.at < TTL_MS) return hit.releases;
  const previousFailure = failed.get(repo);
  if (previousFailure && now - previousFailure.at < RETRY_COOLDOWN_MS) {
    if (hit) return hit.releases;
    throw previousFailure.error;
  }

  let pending = inFlight.get(repo);
  if (!pending) {
    pending = Promise.resolve().then(() => requestReleases(repo, options)).then(releases => {
      if (inFlight.get(repo) === pending) {
        failed.delete(repo);
        cache.set(repo, { at: Date.now(), releases });
      }
      return releases;
    }, error => {
      if (inFlight.get(repo) === pending) failed.set(repo, { at: Date.now(), error });
      throw error;
    }).finally(() => {
      if (inFlight.get(repo) === pending) inFlight.delete(repo);
    });
    inFlight.set(repo, pending);
  }

  try { return await pending; }
  catch (err) {
    if (hit) return hit.releases;
    throw err;
  }
}

/** Published stable versions, newest first, with explicit coverage for each bounded history scan. */
export async function listApps(opts = {}) {
  const failures = new Map();
  const repos = [...new Set(APPS.map((a) => a.repo))];
  const loaded = new Map(await Promise.all(repos.map(async (r) => {
    try { return [r, await fetchReleases(r, opts)]; } catch (err) { failures.set(r, err?.message ?? String(err)); return [r, null]; }
  })));
  return APPS.map(({ asset, repo, ...app }) => {
    const catalog = loaded.get(repo);
    const byVersion = new Map();
    for (const rel of catalog?.releases ?? []) {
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
    return { ...app, repo, latest: versions[0]?.version ?? null, versions,
      available: catalog !== null, history_complete: catalog?.historyComplete === true, error: failures.get(repo) ?? null };
  });
}

export function _resetAppsCache() {
  cache.clear();
  inFlight.clear();
  failed.clear();
}
