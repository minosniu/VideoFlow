export function createReleaseState() {
  let isOpen = false;
  let sha = '';
  let seq = 0;
  let status = 'idle';
  let preview = null;
  let controller = null;

  function abortCurrent() {
    if (controller) {
      controller.abort();
      controller = null;
    }
  }

  function startRequest(nextSha) {
    abortCurrent();
    seq += 1;
    sha = nextSha || '';
    status = 'loading';
    preview = null;
    controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    return { seq, signal: controller ? controller.signal : undefined };
  }

  return {
    open(nextSha) {
      isOpen = true;
      return startRequest(nextSha);
    },
    setTarget(nextSha) {
      if (!isOpen) {
        sha = nextSha || '';
        return { seq, signal: undefined };
      }
      return startRequest(nextSha);
    },
    close() {
      seq += 1;
      abortCurrent();
      isOpen = false;
      status = 'idle';
      preview = null;
    },
    acceptPreview(requestSeq, data) {
      if (!isOpen || requestSeq !== seq) return false;
      status = 'ready';
      preview = data;
      controller = null;
      return true;
    },
    failPreview(requestSeq, err) {
      if (err && err.name === 'AbortError') return false;
      if (!isOpen || requestSeq !== seq) return false;
      status = 'unavailable';
      preview = null;
      controller = null;
      return true;
    },
    snapshot() {
      return { isOpen, sha, seq, status, preview };
    },
  };
}

export function summarizePreview(preview) {
  const s = (preview && preview.summary) || {};
  const counts = {
    added: Number(s.added || 0),
    modified: Number(s.modified || 0),
    deleted: Number(s.deleted || 0),
    unchanged: Number(s.unchanged || 0),
    reused: Number(s.reused || 0),
  };
  const baseTags = Array.isArray(preview && preview.baseTags)
    ? preview.baseTags.map((b) => (typeof b === 'string' ? b : b.tag))
    : [];
  return {
    counts,
    baseTags,
    multipleBaselines: Boolean(preview && preview.multipleBaselines),
    missingCount: Number(s.missingObjects || 0),
    sizeMismatchCount: Number(s.sizeMismatch || 0),
  };
}

export function normalizeTagInput(raw) {
  const tag = typeof raw === 'string' ? raw.trim() : '';
  if (!tag) return { errorKey: 'release.tagRequired' };
  return { tag };
}

export function releaseErrorText(code, message, t) {
  const resolvedCode = code || 'RELEASE_FAILED';
  const key = `error.${resolvedCode}`;
  const translated = t(key);
  return translated !== key ? translated : `${resolvedCode}: ${message || ''}`;
}
