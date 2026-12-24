/**
 * Pure controller and formatters for the read-only text artifact viewer.
 */
export function createArtifactViewerState() {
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

export function formatArtifactContent(content, ext, { pretty = false } = {}) {
  const raw = typeof content === 'string' ? content : '';
  const normExt = typeof ext === 'string' ? ext.toLowerCase() : '';
  if (!pretty || normExt !== '.json') {
    return { text: raw, parseError: false };
  }
  try {
    const parsed = JSON.parse(raw);
    return { text: JSON.stringify(parsed, null, 2), parseError: false };
  } catch {
    return { text: raw, parseError: true };
  }
}

export function artifactErrorMessage(code, status, translateFn) {
  const tr = typeof translateFn === 'function' ? translateFn : (k) => k;
  if (status === 415 || code === 'NOT_TEXT') {
    return tr('artifacts.notText');
  }
  if (code) {
    return `${tr('artifacts.loadFailed')} (${code})`;
  }
  return tr('artifacts.loadFailed');
}
