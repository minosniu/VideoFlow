export function createDoubleClickDetector(opts = {}) {
  const windowMs = typeof opts.windowMs === 'number' ? opts.windowMs : 400;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  let lastKey = null;
  let lastTime = -Infinity;

  return {
    hit(nodeKey) {
      const t = now();
      if (lastKey === nodeKey && t - lastTime <= windowMs) {
        lastKey = null;
        lastTime = -Infinity;
        return true;
      }
      lastKey = nodeKey;
      lastTime = t;
      return false;
    },
    reset() {
      lastKey = null;
      lastTime = -Infinity;
    },
  };
}

export function listBranchRefs(refs) {
  if (!Array.isArray(refs)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of refs) {
    if (typeof raw !== 'string') continue;
    let r = raw.trim();
    if (!r) continue;
    if (r.startsWith('HEAD -> ')) {
      r = r.slice('HEAD -> '.length).trim();
    }
    if (!r || r === 'HEAD' || r.startsWith('tag: ') || r.startsWith('refs/') || r.endsWith('/HEAD')) {
      continue;
    }
    if (seen.has(r)) continue;
    seen.add(r);
    out.push(r);
  }
  return out;
}

export function pickBranchRef(refs) {
  const list = listBranchRefs(refs);
  return list.length > 0 ? list[0] : null;
}

export function formatCompactTime(iso) {
  if (typeof iso !== 'string' || !iso.trim()) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function createGraphClickController(opts = {}) {
  const rowDetector = createDoubleClickDetector(opts);
  const tagDetector = createDoubleClickDetector(opts);
  return {
    rowHit(sha) {
      return rowDetector.hit(sha);
    },
    tagHit(key) {
      return tagDetector.hit(key);
    },
    reset() {
      rowDetector.reset();
      tagDetector.reset();
    },
  };
}

export function tagClickKey(sha, tag, tagOid) {
  return `${sha ?? ''}\0${tag ?? ''}\0${tagOid ?? ''}`;
}

export function resolveTagCheckout({ sha, tag, tagOid }) {
  if (!tagOid) {
    return { ok: false, reason: 'TAG_OID_MISSING' };
  }
  return {
    ok: true,
    payload: {
      sha,
      ref: tag,
      expectedTagOid: tagOid,
    },
  };
}
