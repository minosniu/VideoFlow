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

export function pickBranchRef(refs) {
  if (!Array.isArray(refs)) return null;
  for (const raw of refs) {
    if (typeof raw !== 'string') continue;
    let r = raw.trim();
    if (!r) continue;
    if (r.startsWith('HEAD -> ')) {
      r = r.slice('HEAD -> '.length).trim();
    }
    if (!r || r === 'HEAD' || r.startsWith('tag: ') || r.startsWith('refs/')) continue;
    return r;
  }
  return null;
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
