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
