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

export const GRID_SPEEDS = [0.25, 0.5, 1, 1.5, 2];
export const GRID_STEP_SECONDS = 1 / 30;

function isValidDuration(d) {
  return typeof d === 'number' && Number.isFinite(d) && d > 0;
}

export function selectClock(cells) {
  let best = null;
  let bestDuration = 0;
  for (const cell of cells || []) {
    if (!cell || cell.status === 'error' || !cell.video) continue;
    const d = cell.video.duration;
    if (!isValidDuration(d)) continue;
    if (d > bestDuration) {
      bestDuration = d;
      best = cell;
    }
  }
  return best;
}

export function clampTime(t, max) {
  if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) return 0;
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return 0;
  return Math.min(t, max);
}

export function seekTargetFor(t, duration) {
  if (!isValidDuration(duration)) return 0;
  return clampTime(t, duration);
}

export function stepTime(t, dir, max) {
  const step = dir < 0 ? -GRID_STEP_SECONDS : GRID_STEP_SECONDS;
  return clampTime((Number.isFinite(t) ? t : 0) + step, max);
}

export function shouldHandleGridKey(event, ctx = {}) {
  if (!event) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.isComposing) return false;
  if (ctx.dialogOpen) return false;
  const tag = String(ctx.tagName || (event.target && event.target.tagName) || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false;
  if (ctx.isContentEditable || (event.target && event.target.isContentEditable)) return false;
  return event.key === ',' || event.key === '.';
}

export function createGridSync({ getCells, isLive = () => true, render = () => {} }) {
  let clockKey = null;
  let maxDuration = 0;
  let currentTime = 0;
  let speed = 1;
  let scrubbing = false;

  function emit() {
    render({ clockKey, maxDuration, currentTime, speed, scrubbing });
  }

  function applySpeedToCell(cell) {
    if (!cell || !cell.video) return;
    cell.video.defaultPlaybackRate = speed;
    cell.video.playbackRate = speed;
  }

  function applyTimeToCell(cell) {
    if (!cell || !cell.video || cell.status === 'error') return;
    cell.video.currentTime = seekTargetFor(currentTime, cell.video.duration);
  }

  function recompute() {
    const live = Array.from(getCells() || []).filter((c) => c && isLive(c.key, c));
    const clock = selectClock(live);
    clockKey = clock ? clock.key : null;
    maxDuration = clock && isValidDuration(clock.video.duration) ? clock.video.duration : 0;
    currentTime = clampTime(currentTime, maxDuration);
    emit();
  }

  function setTime(t) {
    currentTime = clampTime(t, maxDuration);
    for (const cell of getCells() || []) {
      if (!cell || !isLive(cell.key, cell) || cell.status === 'error' || !cell.video) continue;
      cell.video.currentTime = seekTargetFor(currentTime, cell.video.duration);
    }
    emit();
  }

  function setSpeed(nextSpeed) {
    if (!GRID_SPEEDS.includes(nextSpeed)) return;
    speed = nextSpeed;
    for (const cell of getCells() || []) {
      if (!cell || !isLive(cell.key, cell) || !cell.video) continue;
      applySpeedToCell(cell);
    }
    emit();
  }

  function setScrubbing(flag) {
    scrubbing = Boolean(flag);
    emit();
  }

  function onTimeUpdate(cell) {
    if (!cell || !isLive(cell.key, cell) || cell.key !== clockKey || scrubbing) return;
    const t = cell.video && typeof cell.video.currentTime === 'number' ? cell.video.currentTime : 0;
    currentTime = clampTime(t, maxDuration);
    emit();
  }

  function playAll(playCell) {
    const cells = Array.from(getCells() || []).filter((c) => c && isLive(c.key, c) && c.status !== 'error');
    for (const cell of cells) {
      applySpeedToCell(cell);
      const dur = cell.video ? cell.video.duration : NaN;
      if (isValidDuration(dur) && currentTime >= dur) {
        // Skip ended cells so browsers do not restart them from 0.
        continue;
      }
      cell.userPaused = false;
      if (typeof playCell === 'function') {
        playCell(cell);
      } else if (cell.video && typeof cell.video.play === 'function') {
        cell.video.play();
      }
    }
    emit();
  }

  function pauseAll() {
    for (const cell of getCells() || []) {
      if (!cell || !isLive(cell.key, cell)) continue;
      cell.userPaused = true;
      if (cell.video && typeof cell.video.pause === 'function') {
        try { cell.video.pause(); } catch {}
      }
    }
    emit();
  }

  function step(dir) {
    pauseAll();
    setTime(stepTime(currentTime, dir, maxDuration));
  }

  function reset() {
    clockKey = null;
    maxDuration = 0;
    currentTime = 0;
    speed = 1;
    scrubbing = false;
    emit();
  }

  return {
    getState: () => ({ clockKey, maxDuration, currentTime, speed, scrubbing }),
    applySpeedToCell,
    applyTimeToCell,
    recompute,
    setTime,
    setSpeed,
    setScrubbing,
    onTimeUpdate,
    playAll,
    pauseAll,
    step,
    reset,
  };
}
