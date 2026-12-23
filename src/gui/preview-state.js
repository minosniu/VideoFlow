/**
 * Pure token-based preview controller.
 * Ensures stale async responses are discarded and in-flight requests are aborted on close/replace.
 */
export function createPreviewState() {
  let seq = 0;
  let currentToken = 0;
  let currentKey = null;
  let controller = null;

  return {
    open(key) {
      if (controller) {
        controller.abort();
      }
      seq += 1;
      currentToken = seq;
      currentKey = key;
      controller = typeof AbortController === 'function' ? new AbortController() : null;
      return {
        token: currentToken,
        key,
        signal: controller ? controller.signal : undefined,
      };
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
    },
  };
}
