export const GRID_MAX = 4;

export function gridKey({ sha, path, oid }) {
  return `${sha}\0${path}\0${oid}`;
}

export function createGridState({ max = GRID_MAX } = {}) {
  const byKey = new Map();

  return {
    items() {
      return Array.from(byKey.values());
    },
    keys() {
      return Array.from(byKey.keys());
    },
    size() {
      return byKey.size;
    },
    has(key) {
      return byKey.has(key);
    },
    add({ sha, path, oid }) {
      const key = gridKey({ sha, path, oid });
      // Check duplicate first, then capacity.
      if (byKey.has(key)) {
        return { ok: false, reason: 'duplicate' };
      }
      if (byKey.size >= max) {
        return { ok: false, reason: 'full' };
      }
      const item = {
        key,
        sha,
        path,
        oid,
        shortSha: String(sha || '').slice(0, 7),
      };
      byKey.set(key, item);
      return { ok: true, item };
    },
    remove(key) {
      return byKey.delete(key);
    },
    clear() {
      byKey.clear();
    },
  };
}

export function planGridAdd(existingKeys, candidates, capacity = GRID_MAX) {
  const existing = existingKeys instanceof Set ? existingKeys : new Set(existingKeys || []);
  const list = Array.isArray(candidates) ? candidates : [];
  const isBatch = list.length > 1;
  const seen = new Set();
  const toAdd = [];
  const present = [];

  for (const cand of list) {
    if (!cand) continue;
    const key = cand.key || gridKey({ sha: cand.sha, path: cand.path, oid: cand.oid });
    if (seen.has(key)) continue;
    seen.add(key);
    if (existing.has(key)) {
      present.push({ ...cand, key });
    } else {
      toAdd.push({ ...cand, key });
    }
  }

  const free = Math.max(0, capacity - existing.size);
  const need = toAdd.length;
  let reason = null;

  if (need === 0 && present.length > 0) {
    reason = isBatch ? 'all-present' : 'duplicate';
  } else if (need > free) {
    reason = isBatch ? 'insufficient' : 'full';
  }

  return { toAdd, present, free, need, reason };
}

export function createPlayerTable({ logError = () => {} } = {}) {
  const table = new Map();

  function runStep(key, step, fn, errors) {
    if (typeof fn !== 'function') return;
    try {
      fn();
    } catch (error) {
      errors.push({ key, step, error });
      try {
        logError({ key, step, error });
      } catch {
        // Never let logger failure abort cleanup.
      }
    }
  }

  function release(inst, ops = {}) {
    if (!inst) return { released: false, errors: [] };
    if (inst.releasing) return { released: false, errors: [] };
    inst.releasing = true;

    const key = inst.key;
    const errors = [];

    if (table.get(key) === inst) {
      table.delete(key);
    }

    runStep(key, 'removeMember', () => ops.removeMember && ops.removeMember(key), errors);
    runStep(key, 'removeNode', () => ops.removeNode && ops.removeNode(inst), errors);
    runStep(key, 'unbind', () => ops.unbind && ops.unbind(inst), errors);
    runStep(key, 'pause', () => ops.pause && ops.pause(inst), errors);
    runStep(key, 'clearSrc', () => ops.clearSrc && ops.clearSrc(inst), errors);
    runStep(key, 'load', () => ops.load && ops.load(inst), errors);

    inst.mounted = false;
    return { released: true, errors };
  }

  function releaseAll(instances, ops = {}) {
    const list = Array.from(instances || []);
    const allErrors = [];
    let releasedCount = 0;
    for (const inst of list) {
      const res = release(inst, ops);
      if (res.released) releasedCount += 1;
      if (res.errors.length > 0) allErrors.push(...res.errors);
    }
    return { releasedCount, errors: allErrors };
  }

  return {
    get(key) {
      return table.get(key);
    },
    has(key) {
      return table.has(key);
    },
    set(key, inst) {
      table.set(key, inst);
    },
    delete(key) {
      return table.delete(key);
    },
    values() {
      return Array.from(table.values());
    },
    size() {
      return table.size;
    },
    clear() {
      table.clear();
    },
    isLive(key, inst) {
      return Boolean(inst) && table.get(key) === inst && inst.releasing === false;
    },
    release,
    releaseAll,
  };
}

export function commitBatch({ grid, table, batch, mountAll, releaseOps }) {
  const entries = Array.isArray(batch) ? batch : [];
  try {
    for (const inst of entries) {
      const res = grid.add({ sha: inst.sha, path: inst.path, oid: inst.oid });
      if (!res.ok) {
        throw new Error(`grid.add failed for ${inst.key}: ${res.reason}`);
      }
      table.set(inst.key, inst);
    }
    if (typeof mountAll === 'function') {
      mountAll(entries);
    }
    return { ok: true, count: entries.length };
  } catch (error) {
    table.releaseAll(entries, {
      removeMember: (key) => grid.remove(key),
      ...(releaseOps || {}),
    });
    return { ok: false, error };
  }
}

export function gridLayout(n) {
  if (n <= 0) return { hidden: true, cols: 0, rows: 0, cls: '' };
  if (n === 1) return { hidden: false, cols: 1, rows: 1, cls: 'n1' };
  if (n === 2) return { hidden: false, cols: 2, rows: 1, cls: 'n2' };
  return { hidden: false, cols: 2, rows: 2, cls: 'n4' };
}

export function shouldAutoplayNew(cells) {
  const playable = (cells || []).filter((c) => c && c.status !== 'error');
  if (playable.length === 0) return true;
  return !playable.every((c) => c.userPaused === true);
}

export function toggleLabelKey(cells) {
  const anyPlaying = (cells || []).some((c) => c && c.status === 'playing');
  return anyPlaying ? 'grid.pauseAll' : 'grid.playAll';
}

export function placePopover(anchorRect, popSize, viewport, margin = 8) {
  const gap = 6;
  const maxLeft = Math.max(margin, viewport.width - popSize.width - margin);
  const left = Math.max(margin, Math.min(anchorRect.left + 20, maxLeft));

  const belowTop = anchorRect.bottom + gap;
  const fitsBelow = belowTop + popSize.height <= viewport.height - margin;

  const aboveTop = anchorRect.top - gap - popSize.height;
  const fitsAbove = aboveTop >= margin;

  let placement = 'below';
  let top = belowTop;

  if (!fitsBelow && fitsAbove) {
    placement = 'above';
    top = aboveTop;
  } else if (!fitsBelow && !fitsAbove) {
    // Neither side fits completely; pick the side with more room and clamp.
    const spaceBelow = viewport.height - margin - anchorRect.bottom;
    const spaceAbove = anchorRect.top - margin;
    if (spaceAbove > spaceBelow) {
      placement = 'above';
      top = aboveTop;
    } else {
      placement = 'below';
      top = belowTop;
    }
    const maxTop = Math.max(margin, viewport.height - popSize.height - margin);
    top = Math.max(margin, Math.min(top, maxTop));
  }

  return { left, top, placement };
}

export function isInHoverBridge(point, anchorRect, popRect, placement) {
  if (!point || !anchorRect || !popRect) return false;
  const tol = 1;
  const minX = Math.min(anchorRect.left, popRect.left) - tol;
  const maxX = Math.max(anchorRect.right, popRect.right) + tol;
  if (point.x < minX || point.x > maxX) return false;

  if (placement === 'above') {
    const minY = popRect.bottom - tol;
    const maxY = anchorRect.top + tol;
    return point.y >= minY && point.y <= maxY;
  }
  const minY = anchorRect.bottom - tol;
  const maxY = popRect.top + tol;
  return point.y >= minY && point.y <= maxY;
}
