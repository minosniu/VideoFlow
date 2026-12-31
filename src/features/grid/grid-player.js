import { createGridSync, gridKey, gridLayout, toggleLabelKey } from './grid-state.js';

export function createGridPlayer({
  grid,
  players,
  api,
  t,
  el,
  getCompareMarks,
  clearCompareMarks,
  getPendingKeys,
  onCancelCompare,
  getElementById = (id) => document.getElementById(id),
}) {
  const playerReleaseOps = {
    removeMember: (key) => grid.remove(key),
    removeNode: (inst) => { if (inst.el) inst.el.remove(); },
    unbind: (inst) => { if (inst.detach) inst.detach(); },
    pause: (inst) => { if (inst.video) inst.video.pause(); },
    clearSrc: (inst) => { if (inst.video) inst.video.removeAttribute('src'); },
    load: (inst) => { if (inst.video) inst.video.load(); },
  };

  function renderGridSync(state) {
    const timeline = getElementById('grid-timeline');
    const timeOut = getElementById('grid-time');
    const speedSel = getElementById('grid-speed');
    const stepPrev = getElementById('grid-step-prev');
    const stepNext = getElementById('grid-step-next');
    const disabled = !(state.maxDuration > 0);
    if (timeline) {
      timeline.max = String(disabled ? 0 : state.maxDuration);
      timeline.disabled = disabled;
      if (!state.scrubbing) {
        timeline.value = String(state.currentTime);
      }
    }
    if (stepPrev) stepPrev.disabled = disabled;
    if (stepNext) stepNext.disabled = disabled;
    if (timeOut) {
      timeOut.textContent = `${state.currentTime.toFixed(2)}s`;
    }
    if (speedSel && String(speedSel.value) !== String(state.speed)) {
      speedSel.value = String(state.speed);
    }
  }

  const sync = createGridSync({
    getCells: () => players.values(),
    isLive: (key, cell) => players.isLive(key, cell),
    render: renderGridSync,
  });

  function updateGridToolbar() {
    const btn = getElementById('grid-toggle');
    if (!btn) return;
    const key = toggleLabelKey(players.values());
    btn.textContent = t(key);
  }

  function applyGridLayout() {
    const panel = getElementById('grid-panel');
    const cellsEl = getElementById('grid-cells');
    if (!panel || !cellsEl) return;
    const layout = gridLayout(grid.size());
    panel.hidden = layout.hidden;
    panel.classList.remove('rows-1', 'rows-2');
    cellsEl.classList.remove('n1', 'n2', 'n4');
    if (!layout.hidden) {
      panel.classList.add(layout.rows === 1 ? 'rows-1' : 'rows-2');
      if (layout.cls) cellsEl.classList.add(layout.cls);
    }
    updateGridToolbar();
  }

  function renderGridMarks() {
    const marks = getCompareMarks();
    for (const cell of players.values()) {
      if (!cell.markBadge) continue;
      if (marks && cell.key === marks.historyKey) {
        cell.markBadge.hidden = false;
        cell.markBadge.className = 'grid-cell-mark history';
        cell.markBadge.textContent = t('grid.markHistory');
      } else if (marks && cell.key === marks.currentKey) {
        cell.markBadge.hidden = false;
        cell.markBadge.className = 'grid-cell-mark current';
        cell.markBadge.textContent = t('grid.markCurrent');
      } else {
        cell.markBadge.hidden = true;
        cell.markBadge.textContent = '';
      }
    }
  }

  function renderGridLabels() {
    for (const cell of players.values()) {
      if (cell.removeBtn) cell.removeBtn.textContent = t('grid.remove');
      if (cell.errorText) cell.errorText.textContent = t('grid.cannotPlay');
      if (cell.errorRemoveBtn) cell.errorRemoveBtn.textContent = t('grid.remove');
    }
    renderGridMarks();
    updateGridToolbar();
  }

  function removeGridCell(key) {
    if (getPendingKeys().includes(key)) {
      onCancelCompare(true);
    }
    const marks = getCompareMarks();
    if (marks && (key === marks.historyKey || key === marks.currentKey)) {
      clearCompareMarks();
    }
    const cell = players.get(key);
    if (cell) {
      players.release(cell, playerReleaseOps);
    } else {
      grid.remove(key);
    }
    applyGridLayout();
    sync.recompute();
  }

  function clearGrid() {
    onCancelCompare(true);
    clearCompareMarks();
    players.releaseAll(players.values(), playerReleaseOps);
    grid.clear();
    sync.reset();
    applyGridLayout();
  }

  function playGridCell(cell) {
    if (!cell || !players.isLive(cell.key, cell) || cell.status === 'error') return;
    const p = cell.video.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        if (!players.isLive(cell.key, cell)) return;
        if (err && err.name === 'NotAllowedError') {
          cell.status = 'blocked';
          updateGridToolbar();
        }
      });
    }
  }

  function createGridPlayerCell(item, batch) {
    const key = item.key || gridKey({ sha: item.sha, path: item.path, oid: item.oid });
    const shortSha = item.shortSha || String(item.sha || '').slice(0, 7);
    const cell = {
      key,
      sha: item.sha,
      path: item.path,
      oid: item.oid,
      shortSha,
      item: { ...item, key, shortSha },
      el: null,
      video: null,
      removeBtn: null,
      errorText: null,
      errorRemoveBtn: null,
      errorOverlay: null,
      status: 'loading',
      userPaused: false,
      mounted: false,
      releasing: false,
      detach: () => {},
    };
    if (Array.isArray(batch)) {
      batch.push(cell);
    }

    const removeBtn = el('button', {
      type: 'button',
      class: 'grid-cell-remove',
      onclick: () => removeGridCell(key),
    }, t('grid.remove'));
    const errorText = el('div', { class: 'grid-cell-error-text' }, t('grid.cannotPlay'));
    const errorRemoveBtn = el('button', {
      type: 'button',
      onclick: () => removeGridCell(key),
    }, t('grid.remove'));
    const errorOverlay = el('div', { class: 'grid-cell-error', hidden: '' }, errorText, errorRemoveBtn);

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('controls', '');
    video.setAttribute('preload', 'auto');
    video.src = api.mediaUrl(item.sha, item.path, item.oid);

    const markBadge = el('span', { class: 'grid-cell-mark', hidden: '' });
    const head = el('div', { class: 'grid-cell-head' },
      el('div', { class: 'grid-cell-meta' },
        markBadge,
        el('span', { class: 'grid-cell-path mono', title: item.path }, item.path),
        el('span', { class: 'grid-cell-sha mono' }, shortSha),
      ),
      removeBtn,
    );
    const cellEl = el('div', { class: 'grid-cell', 'data-grid-key': key }, head, video, errorOverlay);

    cell.el = cellEl;
    cell.video = video;
    cell.markBadge = markBadge;
    cell.removeBtn = removeBtn;
    cell.errorText = errorText;
    cell.errorRemoveBtn = errorRemoveBtn;
    cell.errorOverlay = errorOverlay;

    const onPlay = () => {
      if (!players.isLive(key, cell)) return;
      cell.userPaused = false;
      updateGridToolbar();
    };
    const onPlaying = () => {
      if (!players.isLive(key, cell)) return;
      cell.status = 'playing';
      updateGridToolbar();
    };
    const onPause = () => {
      if (!players.isLive(key, cell) || video.ended || video.error) return;
      cell.userPaused = true;
      cell.status = 'paused';
      updateGridToolbar();
    };
    const onEnded = () => {
      if (!players.isLive(key, cell)) return;
      cell.status = 'ended';
      updateGridToolbar();
    };
    const onError = () => {
      if (!players.isLive(key, cell)) return;
      cell.status = 'error';
      errorOverlay.hidden = false;
      sync.recompute();
      updateGridToolbar();
    };
    const onMetadata = () => {
      if (!players.isLive(key, cell)) return;
      sync.applySpeedToCell(cell);
      sync.applyTimeToCell(cell);
      sync.recompute();
    };
    const onDurationChange = () => {
      if (!players.isLive(key, cell)) return;
      sync.recompute();
    };
    const onTimeUpdate = () => {
      if (!players.isLive(key, cell)) return;
      sync.onTimeUpdate(cell);
    };

    video.addEventListener('play', onPlay);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('pause', onPause);
    video.addEventListener('ended', onEnded);
    video.addEventListener('error', onError);
    video.addEventListener('loadedmetadata', onMetadata);
    video.addEventListener('durationchange', onDurationChange);
    video.addEventListener('timeupdate', onTimeUpdate);
    cell.detach = () => {
      video.removeEventListener('play', onPlay);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('error', onError);
      video.removeEventListener('loadedmetadata', onMetadata);
      video.removeEventListener('durationchange', onDurationChange);
      video.removeEventListener('timeupdate', onTimeUpdate);
    };

    return cell;
  }

  function mountGridBatch(batch) {
    const cellsEl = getElementById('grid-cells');
    const frag = document.createDocumentFragment();
    for (const cell of batch) {
      frag.append(cell.el);
      cell.mounted = true;
    }
    cellsEl.append(frag);
    sync.recompute();
  }

  return {
    sync,
    playerReleaseOps,
    updateGridToolbar,
    applyGridLayout,
    renderGridMarks,
    renderGridLabels,
    removeGridCell,
    clearGrid,
    playGridCell,
    createGridPlayer: createGridPlayerCell,
    mountGridBatch,
  };
}
