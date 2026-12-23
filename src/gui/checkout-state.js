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
    if (!r || r === 'HEAD' || r.startsWith('tag: ')) continue;
    return r;
  }
  return null;
}
