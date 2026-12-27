function postJson(path, body) {
  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function mediaUrl(sha, path, oid) {
  return `/api/media?sha=${encodeURIComponent(sha)}&path=${encodeURIComponent(path)}&oid=${encodeURIComponent(oid)}`;
}

export function probeMedia(url, opts = {}) {
  return fetch(url, {
    headers: { Range: 'bytes=0-0' },
    cache: 'no-store',
    signal: opts.signal,
  });
}

export function getSnapshots() {
  return fetch('/api/snapshots');
}

export function getRevision(opts = {}) {
  const init = {};
  if (opts.signal) init.signal = opts.signal;
  if (opts.cache) init.cache = opts.cache;
  return fetch('/api/revision', init);
}

export function getShow(sha, compareTo) {
  const params = new URLSearchParams({ sha });
  if (compareTo) params.set('compareTo', compareTo);
  return fetch(`/api/show?${params.toString()}`);
}

export function getReleaseGraph() {
  return fetch('/api/graph/releases');
}

export function getSaveStatus(requestId) {
  return fetch(`/api/save/status?requestId=${encodeURIComponent(requestId)}`);
}

export function postCartPreview(body) {
  return postJson('/api/cart/preview', body);
}

export function postCartApply(body) {
  return postJson('/api/cart/apply', body);
}

export function postCartReleaseApplied(body) {
  return postJson('/api/cart/release-applied', body);
}

export function postSavePlan(body) {
  return postJson('/api/save/plan', body);
}

export function postSaveCommit(body) {
  return postJson('/api/save/commit', body);
}

export function postCheckout(body) {
  return postJson('/api/checkout', body);
}

export function postRelease(body) {
  return postJson('/api/release', body);
}

export function getReleasePreview(sha, opts = {}) {
  return fetch(`/api/release/preview?sha=${encodeURIComponent(sha)}`, {
    signal: opts.signal,
  });
}

export function getArtifact(sha, relPath, opts = {}) {
  return fetch(
    `/api/artifact?sha=${encodeURIComponent(sha)}&path=${encodeURIComponent(relPath)}`,
    { signal: opts.signal },
  );
}
