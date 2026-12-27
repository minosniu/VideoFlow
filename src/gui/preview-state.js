/**
 * Pure token-based preview controller.
 * Ensures stale async responses are discarded and in-flight requests are aborted on close/replace.
 */
export function createPreviewState() {
  let seq = 0;
  let currentToken = 0;
  let currentKey = null;
  let currentMode = null;
  let controller = null;

  return {
    open(key, { mode = 'hover' } = {}) {
      if (controller) {
        controller.abort();
      }
      seq += 1;
      currentToken = seq;
      currentKey = key;
      currentMode = mode === 'pinned' ? 'pinned' : 'hover';
      controller = typeof AbortController === 'function' ? new AbortController() : null;
      return {
        token: currentToken,
        key,
        mode: currentMode,
        signal: controller ? controller.signal : undefined,
      };
    },
    mode() {
      return currentMode;
    },
    isPinned() {
      return currentMode === 'pinned';
    },
    pin() {
      if (currentToken === 0) return false;
      currentMode = 'pinned';
      return true;
    },
    isCurrent(token) {
      return currentToken !== 0 && token === currentToken;
    },
    currentKey() {
      return currentKey;
    },
    close() {
      if (controller) {
        controller.abort();
        controller = null;
      }
      currentToken = 0;
      currentKey = null;
      currentMode = null;
    },
  };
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
