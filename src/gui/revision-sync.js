export function createGraphRefresher(deps) {
  let seq = 0;
  let baseline = null;

  return {
    getBaseline() {
      return baseline;
    },
    setBaseline(rev) {
      baseline = rev;
    },
    async refresh(opts = {}) {
      const mySeq = ++seq;
      let revStatus = 0;
      let revValue = null;
      let revOk = false;

      try {
        const revRes = await deps.getRevision();
        revStatus = revRes?.status ?? 0;
        if (revRes && revRes.ok) {
          const data = await revRes.json();
          if (data && typeof data.revision === 'string') {
            revValue = data.revision;
            revOk = true;
          }
        }
      } catch {
        revOk = false;
      }

      if (revStatus === 401) {
        if (mySeq === seq && typeof deps.onUnauthorized === 'function') {
          deps.onUnauthorized();
        }
        return { ok: false, unauthorized: true, committed: false };
      }

      const [snapSettled, relSettled] = await Promise.allSettled([
        deps.getSnapshots(),
        deps.getReleaseGraph(),
      ]);

      if (mySeq !== seq) {
        return { ok: false, stale: true, committed: false };
      }

      const snapRes = snapSettled.status === 'fulfilled' ? snapSettled.value : null;
      const relRes = relSettled.status === 'fulfilled' ? relSettled.value : null;

      if ((snapRes && snapRes.status === 401) || (relRes && relRes.status === 401)) {
        if (typeof deps.onUnauthorized === 'function') {
          deps.onUnauthorized();
        }
        return { ok: false, unauthorized: true, committed: false };
      }

      const snapOk = Boolean(snapRes && snapRes.ok);
      const relOk = Boolean(relRes && relRes.ok);

      let snapData = null;
      let relData = null;
      if (snapOk) {
        try {
          snapData = await snapRes.json();
        } catch {
          snapData = null;
        }
      }
      if (relOk) {
        try {
          relData = await relRes.json();
        } catch {
          relData = null;
        }
      }

      if (mySeq !== seq) {
        return { ok: false, stale: true, committed: false };
      }

      if (typeof deps.onRender === 'function') {
        deps.onRender({ snapData, relData, snapOk, relOk, opts });
      }

      let committed = false;
      if (revOk && snapData !== null && relData !== null) {
        baseline = revValue;
        committed = true;
        if (typeof deps.onBaselineCommitted === 'function') {
          deps.onBaselineCommitted(revValue);
        }
      }

      return { ok: snapData !== null || relData !== null, committed, baseline };
    },
  };
}

export function createRevisionPoller(deps) {
  const intervalMs = typeof deps.intervalMs === 'number' ? deps.intervalMs : 5000;
  const setTimer = deps.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms));
  const clearTimer = deps.clearInterval ?? ((id) => globalThis.clearInterval(id));
  const isVisible = deps.isVisible ?? (() => typeof document === 'undefined' || document.visibilityState === 'visible');

  let timer = null;
  let inFlight = false;
  let stoppedForAuth = false;

  async function tick() {
    if (stoppedForAuth || inFlight || !isVisible()) return;
    inFlight = true;
    const ticket = typeof deps.beginHeadTicket === 'function' ? deps.beginHeadTicket() : undefined;
    try {
      const res = await deps.getRevision();
      if (res && res.status === 401) {
        stoppedForAuth = true;
        stop();
        if (typeof deps.onUnauthorized === 'function') {
          deps.onUnauthorized();
        }
        return;
      }
      if (res && res.ok) {
        const data = await res.json();
        const baseline = deps.getBaseline();
        if (data && typeof data.revision === 'string') {
          if (stoppedForAuth) stoppedForAuth = false;
          if (typeof deps.onHead === 'function') {
            deps.onHead(data.headSha ?? null, ticket);
          }
          if (baseline !== null && data.revision !== baseline) {
            if (typeof deps.onChanged === 'function') {
              deps.onChanged(data.revision);
            }
          }
        }
      }
    } catch {
      // Transient network error: keep timer running.
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (timer !== null || stoppedForAuth || !isVisible()) return;
    timer = setTimer(() => {
      void tick();
    }, intervalMs);
  }

  function stop() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function onVisibilityChange() {
    if (!isVisible()) {
      stop();
      return;
    }
    stoppedForAuth = false;
    void tick().then(() => {
      if (!stoppedForAuth && isVisible()) {
        start();
      }
    });
  }

  function resumeAfterAuth() {
    stoppedForAuth = false;
    if (isVisible()) {
      start();
    }
  }

  return {
    start,
    stop,
    tick,
    onVisibilityChange,
    resumeAfterAuth,
    isStoppedForAuth: () => stoppedForAuth,
    isRunning: () => timer !== null,
  };
}
