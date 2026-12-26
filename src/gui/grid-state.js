export const GRID_MAX = 4;

export function gridKey({ sha, path, oid }) {
  return `${sha}\0${path}\0${oid}`;
}

export function createGridState({ max = GRID_MAX } = {}) {
  const entries = [];
  const byKey = new Map();

  return {
    items() {
      return entries.slice();
    },
    size() {
      return entries.length;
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
      if (entries.length >= max) {
        return { ok: false, reason: 'full' };
      }
      const item = {
        key,
        sha,
        path,
        oid,
        shortSha: String(sha || '').slice(0, 7),
      };
      entries.push(item);
      byKey.set(key, item);
      return { ok: true, item };
    },
    remove(key) {
      const idx = entries.findIndex((it) => it.key === key);
      if (idx === -1) return false;
      entries.splice(idx, 1);
      byKey.delete(key);
      return true;
    },
    clear() {
      entries.length = 0;
      byKey.clear();
    },
  };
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
