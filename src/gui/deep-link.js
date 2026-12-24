const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function parseDeepLink(search) {
  const params = new URLSearchParams(search ?? '');
  const rawSha = params.get('sha');
  let sha = null;
  let invalidSha = false;
  if (rawSha !== null && rawSha !== '') {
    const lower = rawSha.toLowerCase();
    if (SHA_RE.test(lower)) {
      sha = lower;
    } else {
      invalidSha = true;
    }
  }

  const rawFilter = params.get('filter');
  let filter = null;
  if (rawFilter === 'all' || rawFilter === 'releases') {
    filter = rawFilter;
  }

  return { sha, invalidSha, filter };
}

export function resolveInitialSelection(deepLink, snapshots, headSha) {
  if (deepLink?.invalidSha) {
    return { sha: headSha ?? null, warning: 'deeplink.invalidSha' };
  }
  if (deepLink?.sha) {
    const exists = Array.isArray(snapshots) && snapshots.some((s) => s.sha === deepLink.sha);
    if (exists) {
      return { sha: deepLink.sha, warning: null };
    }
    return { sha: headSha ?? null, warning: 'deeplink.missingSha' };
  }
  return { sha: headSha ?? null, warning: null };
}

export function buildDeepLinkSearch({ sha, filter } = {}) {
  const params = new URLSearchParams();
  if (typeof sha === 'string' && SHA_RE.test(sha.toLowerCase())) {
    params.set('sha', sha.toLowerCase());
  }
  if (filter === 'all' || filter === 'releases') {
    params.set('filter', filter);
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}
