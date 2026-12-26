const DRIFT_OK = 0.04;
const DRIFT_HARD = 0.5;
const DRIFT_INTERVAL_MS = 250;
const RATE_SLOW = 0.97;
const RATE_FAST = 1.03;

function isValidDuration(d) {
  return typeof d === 'number' && Number.isFinite(d) && d > 0;
}

export function createReviewPlayback({
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (h) => clearTimeout(h),
  raf = (fn) => setTimeout(() => fn(now()), 16),
  cancelRaf = (h) => clearTimeout(h),
  onChange = () => {},
} = {}) {
  const entries = new Map(); // id -> { id, adapter, kind, off: [] }
  const order = []; // slot order of ids
  let linked = true;
  let intent = 'paused'; // 'playing' | 'paused'
  let t = 0;
  let epoch = 0;
  let audibleId = null;
  let waitingIds = new Set();
  const faults = new Map(); // id -> code
  let loop = { start: null, end: null, enabled: false };
  let loopClearedReason = null;
  let driftTimer = null;
  let rafHandle = null;
  let destroyed = false;

  function emit() {
    if (!destroyed) onChange(view());
  }

  function mediaIds() {
    return order.filter((id) => {
      const e = entries.get(id);
      return e && (e.kind === 'video' || e.kind === 'audio');
    });
  }

  function linkedIds() {
    return linked ? mediaIds() : [];
  }

  function computeTotal() {
    const ids = linkedIds();
    if (ids.length === 0) return 0;
    let min = Infinity;
    for (const id of ids) {
      const e = entries.get(id);
      const d = e?.adapter?.duration;
      if (!isValidDuration(d)) return 0;
      if (d < min) min = d;
    }
    return Number.isFinite(min) ? min : 0;
  }

  function durationsReady() {
    const ids = linkedIds();
    if (ids.length === 0) return false;
    return ids.every((id) => {
      const e = entries.get(id);
      return e && isValidDuration(e.adapter?.duration);
    });
  }

  function leaderId() {
    const ids = linkedIds();
    if (ids.length === 0) return null;
    if (audibleId && ids.includes(audibleId)) return audibleId;
    return ids[0];
  }

  function stopSchedulers() {
    if (driftTimer !== null) {
      clearTimer(driftTimer);
      driftTimer = null;
    }
    if (rafHandle !== null) {
      cancelRaf(rafHandle);
      rafHandle = null;
    }
  }

  function pauseAdapters(ids) {
    for (const id of ids) {
      const e = entries.get(id);
      if (e && e.adapter && e.kind !== 'image') {
        try {
          e.adapter.pause();
          e.adapter.playbackRate = 1;
        } catch {
          // ignore adapter errors on pause
        }
      }
    }
  }

  function pauseGroup({ keepWaiting = false } = {}) {
    epoch += 1;
    intent = 'paused';
    stopSchedulers();
    if (!keepWaiting) waitingIds = new Set();
    pauseAdapters(mediaIds());
  }

  function clampT(val, total) {
    if (!Number.isFinite(val) || val < 0) return 0;
    if (total > 0 && val > total) return total;
    return val;
  }

  function seekAdapters(ids, target) {
    for (const id of ids) {
      const e = entries.get(id);
      if (e && e.adapter && e.kind !== 'image') {
        try {
          e.adapter.currentTime = target;
        } catch {
          // ignore
        }
      }
    }
  }

  function checkLoopAndEnd() {
    if (!linked || intent !== 'playing') return;
    const total = computeTotal();
    const lid = leaderId();
    if (lid) {
      const cur = entries.get(lid)?.adapter?.currentTime;
      if (typeof cur === 'number' && Number.isFinite(cur)) {
        t = clampT(cur, total);
      }
    }
    if (loop.enabled && loop.start !== null && loop.end !== null && t >= loop.end) {
      t = loop.start;
      seekAdapters(linkedIds(), loop.start);
      return;
    }
    if (total > 0 && t >= total) {
      t = total;
      pauseGroup();
      emit();
    }
  }

  function driftTick() {
    driftTimer = null;
    if (destroyed || !linked || intent !== 'playing' || waitingIds.size > 0) return;
    const lid = leaderId();
    if (!lid) return;
    const leaderTime = entries.get(lid)?.adapter?.currentTime;
    if (typeof leaderTime !== 'number' || !Number.isFinite(leaderTime)) return;
    for (const id of linkedIds()) {
      if (id === lid) {
        const le = entries.get(id);
        if (le) le.adapter.playbackRate = 1;
        continue;
      }
      const e = entries.get(id);
      if (!e || e.kind === 'image') continue;
      const cur = e.adapter.currentTime;
      if (typeof cur !== 'number' || !Number.isFinite(cur)) continue;
      const diff = cur - leaderTime;
      if (Math.abs(diff) <= DRIFT_OK) {
        e.adapter.playbackRate = 1;
      } else if (Math.abs(diff) <= DRIFT_HARD) {
        e.adapter.playbackRate = id === audibleId ? 1 : diff > 0 ? RATE_SLOW : RATE_FAST;
      } else {
        e.adapter.playbackRate = 1;
        e.adapter.currentTime = leaderTime;
      }
    }
    scheduleDrift();
  }

  function scheduleDrift() {
    if (driftTimer !== null) clearTimer(driftTimer);
    driftTimer = setTimer(driftTick, DRIFT_INTERVAL_MS);
  }

  function rafTick() {
    rafHandle = null;
    if (destroyed || !linked || intent !== 'playing') return;
    checkLoopAndEnd();
    if (intent === 'playing' && !destroyed) {
      rafHandle = raf(rafTick);
    }
  }

  function scheduleRaf() {
    if (rafHandle !== null) cancelRaf(rafHandle);
    rafHandle = raf(rafTick);
  }

  function startPlaybackFor(ids, expectedEpoch) {
    for (const id of ids) {
      const e = entries.get(id);
      if (!e || e.kind === 'image') continue;
      let p;
      try {
        p = e.adapter.play();
      } catch {
        if (epoch === expectedEpoch) {
          fault(id, 'PLAY_REJECTED');
        }
        return;
      }
      if (p && typeof p.then === 'function') {
        p.catch(() => {
          if (epoch === expectedEpoch) {
            fault(id, 'PLAY_REJECTED');
          }
        });
      }
    }
  }

  function playDisabledReason() {
    const ids = linkedIds();
    if (mediaIds().length === 0) return 'NO_MEDIA';
    if (linked && ids.some((id) => faults.has(id))) return 'FAULT';
    if (linked && !durationsReady()) return 'DURATION_PENDING';
    return null;
  }

  function validateLoopAgainstTotal(total) {
    if (loop.start === null || loop.end === null) return;
    if (total <= 0 || loop.start < 0 || loop.end <= loop.start || loop.end > total) {
      loop = { start: null, end: null, enabled: false };
      loopClearedReason = 'LOOP_CLEARED';
    }
  }

  function register(id, adapter, kind) {
    if (entries.has(id)) unregister(id);
    const off = [];
    const entry = { id, adapter, kind, off };
    entries.set(id, entry);
    order.push(id);
    if (adapter && kind !== 'image') {
      adapter.muted = id !== audibleId;
      adapter.playbackRate = 1;
      if (typeof adapter.on === 'function') {
        off.push(adapter.on('waiting', () => {
          if (destroyed || !linked || intent !== 'playing') return;
          waitingIds.add(id);
          pauseAdapters(linkedIds().filter((x) => x !== id));
          emit();
        }));
        const onReady = () => {
          if (destroyed || !linked || intent !== 'playing') return;
          if (!waitingIds.has(id)) return;
          const rs = adapter.readyState ?? 3;
          if (rs < 3) return;
          waitingIds.delete(id);
          if (waitingIds.size === 0) {
            const myEpoch = epoch;
            seekAdapters(linkedIds(), t);
            startPlaybackFor(linkedIds(), myEpoch);
            scheduleDrift();
            scheduleRaf();
          }
          emit();
        };
        off.push(adapter.on('canplay', onReady));
        off.push(adapter.on('playing', onReady));
        off.push(adapter.on('error', () => {
          fault(id, 'DECODE_FAILED');
        }));
        off.push(adapter.on('loadedmetadata', () => {
          if (!isValidDuration(adapter.duration)) {
            fault(id, 'DURATION_INVALID');
          } else {
            emit();
          }
        }));
      }
    }
    if (kind !== 'image' && linked) {
      pauseGroup();
      const total = computeTotal();
      t = clampT(t, total);
      validateLoopAgainstTotal(total);
    }
    emit();
  }

  function unregister(id) {
    const e = entries.get(id);
    if (!e) return false;
    for (const fn of e.off) {
      try { fn(); } catch { /* ignore */ }
    }
    if (e.adapter && e.kind !== 'image') {
      try { e.adapter.pause(); } catch { /* ignore */ }
    }
    entries.delete(id);
    const idx = order.indexOf(id);
    if (idx !== -1) order.splice(idx, 1);
    waitingIds.delete(id);
    faults.delete(id);
    if (audibleId === id) {
      audibleId = null;
      for (const other of entries.values()) {
        if (other.adapter && other.kind !== 'image') other.adapter.muted = true;
      }
    }
    if (e.kind !== 'image' && linked) {
      pauseGroup();
      const total = computeTotal();
      t = clampT(t, total);
      validateLoopAgainstTotal(total);
    }
    emit();
    return true;
  }

  function setLinked(nextLinked, { anchorId = null } = {}) {
    const flag = Boolean(nextLinked);
    if (flag === linked) return;
    linked = flag;
    if (linked) {
      pauseGroup();
      const total = computeTotal();
      const anchor = anchorId && entries.has(anchorId) && entries.get(anchorId).kind !== 'image'
        ? entries.get(anchorId)
        : entries.get(mediaIds()[0]);
      const anchorTime = anchor?.adapter?.currentTime;
      t = clampT(typeof anchorTime === 'number' ? anchorTime : t, total);
      seekAdapters(linkedIds(), t);
      validateLoopAgainstTotal(total);
    } else {
      stopSchedulers();
      loop.enabled = false;
    }
    emit();
  }

  function playAll() {
    if (destroyed) return { ok: false, reason: 'DESTROYED' };
    const reason = playDisabledReason();
    if (reason) return { ok: false, reason };
    if (linked) {
      const total = computeTotal();
      if (loop.enabled && loop.start !== null && loop.end !== null && t >= loop.end) {
        t = loop.start;
      } else if (total > 0 && t >= total) {
        t = 0;
      }
      seekAdapters(linkedIds(), t);
      epoch += 1;
      intent = 'playing';
      waitingIds = new Set();
      const myEpoch = epoch;
      startPlaybackFor(linkedIds(), myEpoch);
      scheduleDrift();
      scheduleRaf();
    } else {
      epoch += 1;
      intent = 'playing';
      startPlaybackFor(mediaIds().filter((id) => !faults.has(id)), epoch);
    }
    emit();
    return { ok: true };
  }

  function pauseAll() {
    pauseGroup();
    emit();
  }

  function seek(target) {
    const total = computeTotal();
    const clamped = clampT(Number(target), total);
    t = clamped;
    if (linked) {
      seekAdapters(linkedIds(), t);
    }
    emit();
  }

  function setLoop({ start, end } = {}) {
    const total = computeTotal();
    const s = Number(start);
    const e = Number(end);
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s || (total > 0 && e > total)) {
      return { ok: false, reason: 'LOOP_RANGE' };
    }
    loop = { start: s, end: e, enabled: loop.enabled };
    loopClearedReason = null;
    emit();
    return { ok: true };
  }

  function setLoopEnabled(flag) {
    loop = { ...loop, enabled: Boolean(flag) };
    emit();
  }

  function clearLoop() {
    loop = { start: null, end: null, enabled: false };
    loopClearedReason = null;
    emit();
  }

  function setAudible(id) {
    const prev = audibleId;
    if (prev && entries.has(prev)) {
      const pe = entries.get(prev);
      if (pe.adapter && pe.kind !== 'image') pe.adapter.muted = true;
    }
    if (id && entries.has(id) && entries.get(id).kind !== 'image') {
      audibleId = id;
      const ne = entries.get(id);
      ne.adapter.muted = false;
    } else {
      audibleId = null;
    }
    emit();
  }

  function fault(id, code) {
    const e = entries.get(id);
    if (!e) return;
    faults.set(id, code);
    if (e.kind === 'image') {
      emit();
      return;
    }
    if (linked) {
      pauseGroup();
    } else {
      pauseAdapters([id]);
    }
    emit();
  }

  function retry(id) {
    faults.delete(id);
    emit();
  }

  function destroy() {
    destroyed = true;
    pauseGroup();
    for (const e of entries.values()) {
      for (const fn of e.off) {
        try { fn(); } catch { /* ignore */ }
      }
      if (e.adapter && e.kind !== 'image') {
        try { e.adapter.pause(); } catch { /* ignore */ }
      }
    }
    entries.clear();
    order.length = 0;
  }

  function view() {
    const total = computeTotal();
    return {
      linked,
      intent,
      t,
      total,
      durationsReady: durationsReady(),
      waitingIds: [...waitingIds],
      faults: Object.fromEntries(faults.entries()),
      audibleId,
      loop: { ...loop },
      loopClearedReason,
      playDisabledReason: playDisabledReason(),
      showTransport: mediaIds().length > 0,
    };
  }

  return {
    register,
    unregister,
    setLinked,
    playAll,
    pauseAll,
    seek,
    setLoop,
    setLoopEnabled,
    clearLoop,
    setAudible,
    fault,
    retry,
    destroy,
    view,
    _tickRaf: rafTick,
    _tickDrift: driftTick,
  };
}

export function createSyncSampler({
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (h) => clearTimeout(h),
  read = () => [],
  count = 120,
  startDelayMs = 3000,
  intervalMs = 250,
  maxSpreadMs = 150,
  maxLateMs = 125,
} = {}) {
  let timers = [];
  let cancelled = false;

  function cancel() {
    cancelled = true;
    for (const h of timers) clearTimer(h);
    timers = [];
  }

  function run() {
    return new Promise((resolve) => {
      const t0 = now();
      let pass = 0;
      let worstSpreadMs = 0;
      let done = 0;

      for (let k = 0; k < count; k += 1) {
        const expectedMs = startDelayMs + k * intervalMs;
        const h = setTimer(() => {
          if (cancelled) return;
          const late = now() - (t0 + expectedMs);
          const vals = read();
          let ok = false;
          if (late <= maxLateMs && Array.isArray(vals) && vals.length === 4 && vals.every((v) => typeof v === 'number' && Number.isFinite(v))) {
            const spreadMs = (Math.max(...vals) - Math.min(...vals)) * 1000;
            if (spreadMs > worstSpreadMs) worstSpreadMs = spreadMs;
            ok = spreadMs <= maxSpreadMs;
          }
          if (ok) pass += 1;
          done += 1;
          if (done === count) {
            resolve({ total: count, pass, maxSpreadMs: Math.round(worstSpreadMs) });
          }
        }, expectedMs);
        timers.push(h);
      }
    });
  }

  return { run, cancel };
}
