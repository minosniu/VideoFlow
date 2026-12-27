const HEX_40_RE = /^[0-9a-f]{40}$/i;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const CONTENT_RANGE_RE = /^bytes 0-0\/\d+$/;

export function compareButtonState({ isHead, headSha, asset } = {}) {
  if (isHead) return 'hidden';
  if (!headSha || typeof headSha !== 'string') return 'hidden';
  if (!asset || asset.kind !== 'video') return 'hidden';
  if (asset.diffStatus !== 'modified') return 'hidden';
  if (asset.localAvailable === false) return 'disabled-missing';
  return 'enabled';
}

export function buildComparePair({ listCtx, asset, selectedSha, pageHead, assetSeq } = {}) {
  if (!listCtx || !asset) {
    return { ok: false, reason: 'missing-context' };
  }
  if (listCtx.seq !== assetSeq) {
    return { ok: false, reason: 'stale-seq' };
  }
  const S = listCtx.sha;
  const H = listCtx.headSha;
  if (!HEX_40_RE.test(String(S || '')) || !HEX_40_RE.test(String(H || ''))) {
    return { ok: false, reason: 'invalid-sha' };
  }
  if (selectedSha !== S) {
    return { ok: false, reason: 'selected-sha-mismatch' };
  }
  if (pageHead !== H) {
    return { ok: false, reason: 'page-head-mismatch' };
  }
  if (S === H) {
    return { ok: false, reason: 'same-commit' };
  }
  const oid = asset.oid;
  const baseOid = asset.baseOid;
  if (!HEX_64_RE.test(String(oid || '')) || !HEX_64_RE.test(String(baseOid || ''))) {
    return { ok: false, reason: 'invalid-oid' };
  }
  if (oid === baseOid) {
    return { ok: false, reason: 'same-oid' };
  }
  const path = asset.path;
  if (!path || typeof path !== 'string') {
    return { ok: false, reason: 'missing-path' };
  }
  return {
    ok: true,
    history: { sha: S, path, oid },
    current: { sha: H, path, oid: baseOid },
    reason: null,
  };
}

export function checkProbeResponse({ status, contentRange, byteLength } = {}) {
  if (status !== 206) {
    return { ok: false, reason: 'bad-status' };
  }
  if (typeof contentRange !== 'string' || !CONTENT_RANGE_RE.test(contentRange.trim())) {
    return { ok: false, reason: 'bad-range' };
  }
  if (byteLength !== 1) {
    return { ok: false, reason: 'bad-length' };
  }
  return { ok: true, reason: null };
}

export function createCompareController() {
  let seq = 0;
  let active = null; // { token, pairKey, keys, controller }

  function cancel() {
    if (!active) return;
    const prev = active;
    active = null;
    try {
      prev.controller.abort();
    } catch {
      // Ignore abort errors.
    }
  }

  function start(pairKey, keys = []) {
    if (active && active.pairKey === pairKey) {
      return null;
    }
    const prev = active;
    seq += 1;
    const token = seq;
    const controller = new AbortController();
    active = {
      token,
      pairKey,
      keys: Array.isArray(keys) ? keys.slice() : [],
      controller,
    };
    if (prev) {
      try {
        prev.controller.abort();
      } catch {
        // Ignore abort errors.
      }
    }
    return { token, signal: controller.signal };
  }

  function finish(token) {
    if (active && active.token === token) {
      active = null;
    }
  }

  function isCurrent(token) {
    return Boolean(active) && active.token === token;
  }

  function pendingKeys() {
    return active ? active.keys.slice() : [];
  }

  return {
    start,
    cancel,
    finish,
    isCurrent,
    pendingKeys,
  };
}

export function createHeadTracker() {
  let nextTicket = 0;
  let lastAcceptedTicket = 0;
  let floorTicket = 0;

  return {
    begin() {
      nextTicket += 1;
      return nextTicket;
    },
    markListLoaded() {
      nextTicket += 1;
      floorTicket = nextTicket;
      return floorTicket;
    },
    accept(ticket) {
      if (typeof ticket !== 'number') return false;
      if (ticket < floorTicket) return false;
      if (ticket <= lastAcceptedTicket) return false;
      lastAcceptedTicket = ticket;
      return true;
    },
  };
}

export function hasHeadChanged(listCtx, headSha) {
  if (!listCtx) return false;
  const expected = listCtx.headSha || null;
  const actual = headSha || null;
  return actual !== expected;
}
