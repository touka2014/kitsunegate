// Only contact official release listings. Never send configuration,
// installed versions, node names or admin credentials to the upstreams.
const sources = {
  xray: 'https://api.github.com/repos/XTLS/Xray-core/releases/latest',
  haproxy: 'https://www.haproxy.org/',
};

function compare(a, b) {
  const right = b.split('.').map(Number);
  const left = a.split('.').map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export function releaseInfo(component, installed, body) {
  const current = /\b(\d+\.\d+\.\d+)\b/.exec(installed ?? '')?.[1];
  if (!current) throw new Error('Component version unavailable');
  let latest;
  let branchLatest = null;
  if (component === 'xray') {
    const release = JSON.parse(body);
    if (!release.draft && !release.prerelease)
      latest = /^v?(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1];
  } else if (component === 'haproxy') {
    const versions = Array.from(
      body.matchAll(
        /href=["']\/download\/([0-9]+\.[0-9]+)\/src\/haproxy-(\d+\.\d+\.\d+)\.tar\.gz["']/g,
      ),
      (match) => match[2],
    ).sort((a, b) => compare(b, a));
    latest = versions[0];
    const branch = current.slice(0, current.lastIndexOf('.') + 1);
    branchLatest = versions.find((v) => v.startsWith(branch)) ?? null;
  }
  if (!latest) throw new Error('Invalid upstream release metadata');
  return {
    component,
    current,
    latest,
    branchLatest,
    updateAvailable: compare(latest, current) > 0,
    branchUpdateAvailable: Boolean(
      branchLatest && compare(branchLatest, current) > 0,
    ),
  };
}

async function readListing(component, request) {
  const response = await request(sources[component], {
    signal: AbortSignal.timeout(12000),
    redirect: 'error',
    headers: {
      'User-Agent': 'KitsuneGate',
      Accept:
        component === 'xray' ? 'application/vnd.github+json' : 'text/html',
    },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Upstream unavailable');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Release listing too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createUpdateChecker(request = fetch, now = Date.now) {
  const cache = new Map();
  return async function check(component, installed) {
    if (!Object.hasOwn(sources, component) || !installed)
      throw new Error('Component unavailable');
    let entry = cache.get(component);
    if (!entry || entry.expires <= now()) {
      entry = { expires: Infinity };
      entry.task = readListing(component, request)
        .then((body) => {
          const result = releaseInfo(component, installed, body);
          const timestamp = now();
          entry.expires = timestamp + 10 * 60000;
          return { ...result, checkedAt: new Date(timestamp).toISOString() };
        })
        .catch((error) => {
          entry.expires = now() + 15000;
          throw error;
        });
      cache.set(component, entry);
    }
    return entry.task;
  };
}
