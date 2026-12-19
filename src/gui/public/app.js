const projectSelect = document.querySelector('#project-select');
const refreshBtn = document.querySelector('#refresh-btn');
const statusBanner = document.querySelector('#status-banner');
const progressMeta = document.querySelector('#progress-meta');
const stageList = document.querySelector('#stage-list');
const outputChecks = document.querySelector('#output-checks');
const snapForm = document.querySelector('#snap-form');
const snapLabel = document.querySelector('#snap-label');
const snapBtn = snapForm ? snapForm.querySelector('button[type="submit"]') : null;
const nextBtn = document.querySelector('#next-btn');
const agentSelect = document.querySelector('#agent-select');
const instructionEl = document.querySelector('#instruction');
const runBtn = document.querySelector('#run-btn');
const abortBtn = document.querySelector('#abort-btn');
const runLog = document.querySelector('#run-log');
const fileList = document.querySelector('#file-list');
const filePreview = document.querySelector('#file-preview');
const snapshotList = document.querySelector('#snapshot-list');
const checkoutModal = document.querySelector('#checkout-modal');
const checkoutTitle = document.querySelector('#checkout-title');
const checkoutDirty = document.querySelector('#checkout-dirty');
const checkoutForce = document.querySelector('#checkout-force');
const exactAlignBtn = document.querySelector('#exact-align-btn');
const checkoutCancel = document.querySelector('#checkout-cancel');
const checkoutConfirm = document.querySelector('#checkout-confirm');
const diffList = document.querySelector('#diff-list');
const storyboardMeta = document.querySelector('#storyboard-meta');
const storyboardPlayer = document.querySelector('#storyboard-player');
const storyboardPlayerStatus = document.querySelector('#storyboard-player-status');
const storyboardShots = document.querySelector('#storyboard-shots');
const editSelectedLabel = document.querySelector('#edit-selected-label');
const editClearSelection = document.querySelector('#edit-clear-selection');
const editForm = document.querySelector('#edit-form');
const editInstruction = document.querySelector('#edit-instruction');
const editPreviewBtn = document.querySelector('#edit-preview-btn');
const editCancelBtn = document.querySelector('#edit-cancel-btn');
const editConfirmBtn = document.querySelector('#edit-confirm-btn');
const editRefusalBox = document.querySelector('#edit-refusal-box');
const editRefusalTitle = document.querySelector('#edit-refusal-title');
const editRefusalMessage = document.querySelector('#edit-refusal-message');
const editRefusalDetails = document.querySelector('#edit-refusal-details');
const editReviewBudgetBtn = document.querySelector('#edit-review-budget-btn');
const editPreviewPanel = document.querySelector('#edit-preview-panel');
const editDiffSummary = document.querySelector('#edit-diff-summary');
const editL7Warning = document.querySelector('#edit-l7-warning');
const editWarningsList = document.querySelector('#edit-warnings-list');
const editBudgetSummary = document.querySelector('#edit-budget-summary');
const editStepsList = document.querySelector('#edit-steps-list');
const editRollbackRow = document.querySelector('#edit-rollback-row');
const editRollbackLabel = document.querySelector('#edit-rollback-label');
const editRollbackBtn = document.querySelector('#edit-rollback-btn');
const editLog = document.querySelector('#edit-log');

const EMPTY_PROJECTS_BANNER =
  '当前 VIDEOFLOW_HOME 下没有项目。请在仓库根目录另开一个终端。设置相同的 VIDEOFLOW_HOME。运行 node dist/cli.js init demo --workflow animated-explainer。然后点击 Refresh。';

const state = {
  projectId: '',
  projectLoaded: false,
  running: false,
  loadSeq: 0,
  runId: null,
  eventSource: null,
  checkout: null,
  storyboard: null,
  selectedShotId: null,
  editPreview: null,
  lastBaseSnapshotId: null,
};

function setText(el, text) {
  el.textContent = text;
}

function showBanner(text) {
  if (!text) {
    statusBanner.hidden = true;
    setText(statusBanner, '');
    return;
  }
  statusBanner.hidden = false;
  setText(statusBanner, text);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  const text = await res.text();
  let data = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    const message =
      data && typeof data.message === 'string'
        ? data.message
        : data && typeof data.error === 'string'
          ? data.error
          : `HTTP ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    if (data && typeof data === 'object') {
      if (typeof data.code === 'string') err.code = data.code;
      if (data.budget && typeof data.budget === 'object') err.budget = data.budget;
      if (typeof data.nodeId === 'string') err.nodeId = data.nodeId;
      if (typeof data.step === 'string') err.step = data.step;
      if (typeof data.shotId === 'string') err.shotId = data.shotId;
    }
    throw err;
  }
  return data;
}

function encodeFilePath(rel) {
  return rel
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function fileUrl(projectId, rel) {
  return `/api/projects/${encodeURIComponent(projectId)}/files/${encodeFilePath(rel)}`;
}

function isImage(path) {
  return /\.(png|jpe?g|gif|webp|svg)$/i.test(path);
}

function isAudio(path) {
  return /\.(mp3|wav|ogg|m4a|flac)$/i.test(path);
}

function isVideo(path) {
  return /\.(mp4|webm|mov)$/i.test(path);
}

function isJson(path) {
  return /\.json$/i.test(path);
}

function clear(el) {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function appendLog(text) {
  runLog.append(text);
  runLog.scrollTop = runLog.scrollHeight;
}

function closeRunStream() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function syncProjectActionButtons() {
  const ready = Boolean(state.projectId && state.projectLoaded);
  const running = state.running;
  runBtn.disabled = !ready || running;
  abortBtn.disabled = !running || !state.runId;
  nextBtn.disabled = !ready || running;
  if (snapBtn) {
    snapBtn.disabled = !ready || running;
  }
  editPreviewBtn.disabled = !ready || running;
  editRollbackBtn.disabled = !ready || running || !state.lastBaseSnapshotId;
  updateEditButtons();
}

function setRunning(running) {
  state.running = Boolean(running);
  syncProjectActionButtons();
}

const MAX_PPM_BYTES = 10 * 1024 * 1024;
const MAX_PPM_DIM = 4096;

function decodeP6Ppm(buffer) {
  if (buffer.byteLength > MAX_PPM_BYTES) {
    throw new Error('PPM thumbnail exceeds size limit.');
  }
  const bytes = new Uint8Array(buffer);
  let pos = 0;
  function readToken() {
    while (pos < bytes.length) {
      const b = bytes[pos];
      if (b === 35) {
        while (pos < bytes.length && bytes[pos] !== 10) pos += 1;
      } else if (b === 32 || b === 9 || b === 10 || b === 13) {
        pos += 1;
      } else {
        break;
      }
    }
    const start = pos;
    while (pos < bytes.length) {
      const b = bytes[pos];
      if (b === 32 || b === 9 || b === 10 || b === 13 || b === 35) break;
      pos += 1;
    }
    return new TextDecoder('ascii').decode(bytes.subarray(start, pos));
  }
  const magic = readToken();
  if (magic !== 'P6') throw new Error(`Unsupported PPM format: ${magic}`);
  const width = Number.parseInt(readToken(), 10);
  const height = Number.parseInt(readToken(), 10);
  const maxVal = Number.parseInt(readToken(), 10);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > MAX_PPM_DIM || height > MAX_PPM_DIM) {
    throw new Error('Invalid PPM dimensions.');
  }
  if (maxVal !== 255) throw new Error(`Unsupported PPM maxval: ${maxVal}`);
  if (pos < bytes.length && (bytes[pos] === 32 || bytes[pos] === 9 || bytes[pos] === 10 || bytes[pos] === 13)) {
    pos += 1;
  }
  const expected = width * height * 3;
  if (bytes.length - pos < expected) {
    throw new Error('Truncated PPM pixel data.');
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  let src = pos;
  let dst = 0;
  for (let i = 0; i < width * height; i += 1) {
    rgba[dst] = bytes[src];
    rgba[dst + 1] = bytes[src + 1];
    rgba[dst + 2] = bytes[src + 2];
    rgba[dst + 3] = 255;
    src += 3;
    dst += 4;
  }
  return { width, height, rgba };
}

async function renderPpmIntoCanvas(url, canvas) {
  try {
    const res = await fetch(url);
    if (!res.ok) return;
    const buf = await res.arrayBuffer();
    const { width, height, rgba } = decodeP6Ppm(buf);
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const imgData = new ImageData(rgba, width, height);
      ctx.putImageData(imgData, 0, 0);
    }
  } catch {
    // Keep empty canvas fallback on decode error.
  }
}

function formatAmount(millionths, currency) {
  if (millionths === null || millionths === undefined) return 'unknown';
  const units = (millionths / 1_000_000).toFixed(2);
  return `${currency} ${units}`;
}

function formatBudgetLine(budget) {
  const cur = budget.currency || 'CNY';
  const parts = [];
  if (budget.limit !== null && budget.limit !== undefined) {
    parts.push(`Limit: ${formatAmount(budget.limit, cur)}`);
  } else {
    parts.push('Limit: uncapped');
  }
  parts.push(`Spent: ${formatAmount(budget.spent, cur)}`);
  parts.push(`Reserved: ${formatAmount(budget.reserved, cur)}`);
  if (budget.available !== null && budget.available !== undefined) {
    parts.push(`Available: ${formatAmount(budget.available, cur)}`);
  }
  parts.push(`Estimate: ${budget.estimate === null || budget.estimate === undefined ? 'unavailable' : formatAmount(budget.estimate, cur)}`);
  return parts.join(' · ');
}

function hideRefusalBox() {
  editRefusalBox.hidden = true;
  setText(editRefusalTitle, '');
  setText(editRefusalMessage, '');
  setText(editRefusalDetails, '');
}

function showRefusalBox(payload) {
  const code = payload.code || (payload.budget && payload.budget.code) || 'BUDGET_EXCEEDED';
  let title = 'Edit blocked';
  if (code === 'BUDGET_EXCEEDED') {
    title = 'Over budget';
  } else if (code === 'PRICE_UNKNOWN') {
    title = 'Estimate unavailable';
  } else if (code === 'RECONCILIATION_REQUIRED') {
    title = 'Reconciliation required';
  } else if (code === 'STALE_PLAN') {
    title = 'Preview is stale';
  }
  setText(editRefusalTitle, `${title} (${code})`);
  setText(editRefusalMessage, payload.message || payload.error || 'Operation cannot proceed.');
  const details = [];
  if (payload.shotId) details.push(`Shot: ${payload.shotId}`);
  if (payload.step) details.push(`Step: ${payload.step}`);
  if (payload.nodeId) details.push(`Node: ${payload.nodeId}`);
  if (payload.budget) details.push(formatBudgetLine(payload.budget));
  setText(editRefusalDetails, details.join(' | '));
  editRefusalBox.hidden = false;
  editConfirmBtn.disabled = true;
}

function updateEditButtons() {
  const ready = Boolean(state.projectId && state.projectLoaded);
  const hasPreview = ready && Boolean(state.editPreview);
  const budgetBlocked = Boolean(state.editPreview && state.editPreview.budget && !state.editPreview.budget.allowed);
  editCancelBtn.disabled = !hasPreview || state.running;
  editConfirmBtn.disabled = !hasPreview || budgetBlocked || state.running || Boolean(state.runId);
}

function clearEditPreview(options = {}) {
  state.editPreview = null;
  editPreviewPanel.hidden = true;
  clear(editDiffSummary);
  clear(editWarningsList);
  clear(editStepsList);
  editL7Warning.hidden = true;
  editBudgetSummary.hidden = true;
  if (!options.keepRefusal) {
    hideRefusalBox();
  }
  updateEditButtons();
}

function updateSelectedShotLabel() {
  if (!state.selectedShotId || !state.storyboard) {
    setText(editSelectedLabel, 'No shot selected (specify shot in instruction, e.g. 第三镜头改为夜景)');
    editClearSelection.hidden = true;
    return;
  }
  const shot = (state.storyboard.shots || []).find((s) => s.id === state.selectedShotId);
  if (!shot) {
    state.selectedShotId = null;
    setText(editSelectedLabel, 'No shot selected (specify shot in instruction, e.g. 第三镜头改为夜景)');
    editClearSelection.hidden = true;
    return;
  }
  setText(editSelectedLabel, `Selected: #${shot.index} (${shot.id})`);
  editClearSelection.hidden = false;
}

function playShot(shot) {
  if (!state.storyboard) return;
  if (shot.clipUrl) {
    storyboardPlayer.src = shot.clipUrl;
    setText(storyboardPlayerStatus, `Playing clip #${shot.index} (${shot.id})`);
    void storyboardPlayer.play().catch(() => {});
    return;
  }
  if (state.storyboard.finalVideoUrl) {
    const targetSec = (shot.startMs || 0) / 1000;
    const seekAndPlay = () => {
      try {
        storyboardPlayer.currentTime = targetSec;
      } catch {
        // Ignore seek errors before metadata is ready.
      }
      setText(
        storyboardPlayerStatus,
        `Seeking final video to #${shot.index} (${shot.id}) at ${targetSec.toFixed(2)}s`,
      );
      void storyboardPlayer.play().catch(() => {});
    };
    const currentSrc = storyboardPlayer.getAttribute('data-final-url');
    if (currentSrc !== state.storyboard.finalVideoUrl) {
      storyboardPlayer.setAttribute('data-final-url', state.storyboard.finalVideoUrl);
      storyboardPlayer.src = state.storyboard.finalVideoUrl;
      storyboardPlayer.addEventListener('loadedmetadata', seekAndPlay, { once: true });
    } else {
      seekAndPlay();
    }
  }
}

function renderStoryboard(sb) {
  state.storyboard = sb;
  clear(storyboardShots);
  if (!sb) {
    setText(storyboardMeta, 'No storyboard script available for this project.');
    storyboardPlayer.removeAttribute('src');
    storyboardPlayer.removeAttribute('data-final-url');
    setText(storyboardPlayerStatus, '');
    updateSelectedShotLabel();
    return;
  }
  const hasShots = Array.isArray(sb.shots) && sb.shots.length > 0;
  const hasArtifacts = Array.isArray(sb.artifacts) && sb.artifacts.length > 0;
  if (!hasShots && !sb.finalVideoUrl && !hasArtifacts) {
    setText(storyboardMeta, 'No storyboard script available for this project.');
    storyboardPlayer.removeAttribute('src');
    storyboardPlayer.removeAttribute('data-final-url');
    setText(storyboardPlayerStatus, '');
    updateSelectedShotLabel();
    return;
  }
  setText(
    storyboardMeta,
    `${hasShots ? `${sb.shots.length} shots` : `${hasArtifacts ? `${sb.artifacts.length} artifacts` : 'OpenMontage'}`} · HEAD ${sb.headSnapshotId ?? '(none)'}${sb.dirty ? ' · dirty' : ''}`,
  );
  if (sb.finalVideoUrl) {
    storyboardPlayer.setAttribute('data-final-url', sb.finalVideoUrl);
    storyboardPlayer.src = sb.finalVideoUrl;
    setText(storyboardPlayerStatus, `Final video · HEAD ${sb.headSnapshotId ?? 'workspace'}`);
  } else {
    storyboardPlayer.removeAttribute('src');
    storyboardPlayer.removeAttribute('data-final-url');
    setText(storyboardPlayerStatus, 'Final video not rendered yet.');
  }

  if (!hasShots) {
    updateSelectedShotLabel();
    return;
  }

  for (const shot of sb.shots) {
    const card = document.createElement('article');
    card.className = 'shot-card';
    card.dataset.shotId = shot.id;
    if (state.selectedShotId === shot.id) {
      card.classList.add('selected');
    }

    const head = document.createElement('div');
    head.className = 'shot-head';
    setText(head, `#${shot.index} · ${shot.id} · ${(shot.durationMs / 1000).toFixed(1)}s`);

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'shot-thumb-wrap';
    if (shot.thumbnailUrl && shot.thumbnailUrl.includes('.ppm')) {
      const canvas = document.createElement('canvas');
      canvas.setAttribute('aria-label', `${shot.id} thumbnail`);
      thumbWrap.append(canvas);
      void renderPpmIntoCanvas(shot.thumbnailUrl, canvas);
    } else if (shot.thumbnailUrl) {
      const img = document.createElement('img');
      img.src = shot.thumbnailUrl;
      img.alt = `${shot.id} thumbnail`;
      thumbWrap.append(img);
    } else {
      const empty = document.createElement('span');
      empty.className = 'muted';
      setText(empty, 'No thumbnail');
      thumbWrap.append(empty);
    }

    const visualP = document.createElement('p');
    visualP.className = 'shot-text';
    setText(visualP, `Visual: ${shot.visual}`);

    const narrationP = document.createElement('p');
    narrationP.className = 'shot-text muted';
    setText(narrationP, `Narration: ${shot.narration}`);

    const actions = document.createElement('div');
    actions.className = 'shot-actions';
    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    setText(selectBtn, state.selectedShotId === shot.id ? 'Selected' : 'Select');
    selectBtn.addEventListener('click', () => {
      state.selectedShotId = state.selectedShotId === shot.id ? null : shot.id;
      clearEditPreview();
      renderStoryboard(state.storyboard);
    });
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    setText(playBtn, shot.clipUrl ? 'Play clip' : 'Seek final');
    playBtn.addEventListener('click', () => {
      playShot(shot);
    });
    actions.append(selectBtn, playBtn);

    card.append(head, thumbWrap, visualP, narrationP, actions);
    storyboardShots.append(card);
  }
  updateSelectedShotLabel();
}

function renderEditPreview(preview) {
  state.editPreview = preview;
  hideRefusalBox();
  editPreviewPanel.hidden = false;

  setText(
    editDiffSummary,
    `Shot #${preview.diff.shotIndex} (${preview.diff.shotId}) visual: "${preview.diff.before}" → "${preview.diff.after}" · index: ${preview.indexStatus}`,
  );

  const risk = preview.riskSummary;
  if (risk && risk.l7Risk) {
    const voiceIds = (risk.voiceSteps || []).map((v) => v.shotId || v.nodeId).join(', ');
    setText(
      editL7Warning,
      `Rebuild scope warning (index ${risk.indexStatus}): ${risk.affectedSteps} step(s) across ${risk.affectedShots.length} shot(s) (${risk.affectedShots.join(', ') || 'none'}). Voice rebuilds: ${risk.voiceCount}${voiceIds ? ` (${voiceIds})` : ''} — may incur provider charges.`,
    );
    editL7Warning.hidden = false;
  } else {
    editL7Warning.hidden = true;
  }

  clear(editWarningsList);
  for (const w of preview.warnings || []) {
    const li = document.createElement('li');
    li.className = 'warn';
    setText(li, w);
    editWarningsList.append(li);
  }

  if (preview.budget) {
    setText(editBudgetSummary, `Budget: ${formatBudgetLine(preview.budget)}`);
    editBudgetSummary.hidden = false;
    if (!preview.budget.allowed) {
      showRefusalBox({
        code: preview.budget.code || (preview.budget.estimate === null ? 'PRICE_UNKNOWN' : 'BUDGET_EXCEEDED'),
        message:
          preview.budget.code === 'PRICE_UNKNOWN' || preview.budget.estimate === null
            ? 'Estimate unavailable under an active budget. Paid work is blocked.'
            : 'Estimated cost exceeds the remaining project budget.',
        budget: preview.budget,
      });
    }
  } else {
    editBudgetSummary.hidden = true;
  }

  clear(editStepsList);
  const activeSteps = (preview.steps || []).filter((s) => s.action !== 'reuse');
  if (activeSteps.length === 0) {
    const li = document.createElement('li');
    setText(li, 'No steps require rebuild (all cached).');
    editStepsList.append(li);
  } else {
    for (const step of activeSteps) {
      const li = document.createElement('li');
      li.className = step.action === 'rebuild' ? 'edit-step-rebuild' : 'edit-step-conditional';
      setText(li, `[${step.action}] ${step.nodeId} — ${step.reason}`);
      editStepsList.append(li);
    }
  }
  updateEditButtons();
}

async function loadConfigAndProjects(seq) {
  const [config, projectsBody] = await Promise.all([
    api('/api/config'),
    api('/api/projects'),
  ]);
  if (seq !== state.loadSeq) {
    return null;
  }
  if (!projectsBody || !Array.isArray(projectsBody.projects)) {
    throw new Error('Invalid project list response.');
  }
  clear(agentSelect);
  for (const name of config.agents ?? []) {
    const option = document.createElement('option');
    option.value = name;
    setText(option, name);
    if (name === config.defaultAgent) {
      option.selected = true;
    }
    agentSelect.append(option);
  }

  const projects = projectsBody.projects;
  const previous = state.projectId;
  clear(projectSelect);
  if (projects.length === 0) {
    const option = document.createElement('option');
    option.value = '';
    setText(option, 'No projects');
    projectSelect.append(option);
    state.projectId = '';
    projectSelect.value = '';
    return { empty: true };
  }
  for (const project of projects) {
    const option = document.createElement('option');
    option.value = project.id;
    setText(option, `${project.id} · ${project.workflowId}`);
    projectSelect.append(option);
  }
  const preferred =
    previous ||
    config.selectedProjectId ||
    new URLSearchParams(window.location.search).get('project') ||
    projects[0].id;
  const exists = projects.some((project) => project.id === preferred);
  const nextProjectId = exists ? preferred : projects[0].id;
  if (previous && previous !== nextProjectId) {
    state.selectedShotId = null;
    state.lastBaseSnapshotId = null;
    editRollbackRow.hidden = true;
    setText(editRollbackLabel, '');
    clearEditPreview();
    closeCheckout();
  }
  state.projectId = nextProjectId;
  projectSelect.value = state.projectId;
  return { empty: false };
}

function renderStages(view) {
  clear(stageList);
  const current = view.metadata.currentStage;
  const stages = view.workflow.stages ?? [];
  let seenCurrent = false;
  for (const stage of stages) {
    const item = document.createElement('li');
    item.className = 'stage';
    let kind = 'pending';
    if (view.metadata.status === 'completed') {
      kind = 'done';
    } else if (stage.id === current) {
      kind = 'active';
      seenCurrent = true;
    } else if (!seenCurrent) {
      kind = 'done';
    }
    item.classList.add(kind);
    setText(
      item,
      `${stage.id} · ${stage.contract.gate}${stage.contract.snapshot ? '' : ' · no-snap'}`,
    );
    stageList.append(item);
  }
  setText(
    progressMeta,
    `${view.workflow.name} · ${view.metadata.status} · HEAD ${view.metadata.headSnapshotId ?? '(none)'}${view.dirty ? ' · dirty' : ''}`,
  );

  clear(outputChecks);
  for (const check of view.outputs.checks ?? []) {
    const row = document.createElement('div');
    row.className = check.missing ? 'check missing' : 'check';
    const matched = check.matched.length > 0 ? check.matched.join(', ') : 'none';
    setText(
      row,
      `${check.missing ? 'missing' : 'ready'}  ${check.pattern}  (${matched})`,
    );
    outputChecks.append(row);
  }
}

function mediaEl(tag, src, path) {
  const el = document.createElement(tag);
  el.src = src;
  el.controls = true;
  el.preload = 'metadata';
  el.alt = path;
  return el;
}

function renderPreview(container, path, url) {
  clear(container);
  container.classList.remove('empty');
  if (isImage(path)) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = path;
    container.append(img);
    return;
  }
  if (isAudio(path)) {
    container.append(mediaEl('audio', url, path));
    return;
  }
  if (isVideo(path)) {
    container.append(mediaEl('video', url, path));
    return;
  }
  fetch(url)
    .then((res) => res.text())
    .then((text) => {
      const pre = document.createElement('pre');
      if (isJson(path)) {
        try {
          setText(pre, JSON.stringify(JSON.parse(text), null, 2));
        } catch {
          setText(pre, text);
        }
      } else {
        setText(pre, text);
      }
      clear(container);
      container.append(pre);
    })
    .catch((err) => {
      setText(container, err instanceof Error ? err.message : String(err));
    });
}

function renderFiles(files) {
  clear(fileList);
  if (files.length === 0) {
    const empty = document.createElement('li');
    setText(empty, 'No preview files yet.');
    fileList.append(empty);
    return;
  }
  for (const file of files) {
    const item = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    setText(btn, `${file.path}  (${file.size} B)`);
    btn.addEventListener('click', () => {
      for (const other of fileList.querySelectorAll('button')) {
        other.classList.remove('active');
      }
      btn.classList.add('active');
      renderPreview(filePreview, file.path, fileUrl(state.projectId, file.path));
    });
    item.append(btn);
    fileList.append(item);
  }
}

function renderSnapshots(payload) {
  clear(snapshotList);
  const snaps = payload.snapshots ?? [];
  if (snaps.length === 0) {
    const empty = document.createElement('li');
    setText(empty, 'No snapshots.');
    snapshotList.append(empty);
    return;
  }
  for (const snap of snaps) {
    const item = document.createElement('li');
    const row = document.createElement('div');
    row.className = 'snap';
    const meta = document.createElement('div');
    const title = document.createElement('div');
    setText(title, `${snap.id}  ${snap.label}`);
    const sub = document.createElement('div');
    sub.className = 'muted';
    setText(
      sub,
      `parent ${snap.parent ?? '—'} · stage ${snap.currentStage}`,
    );
    meta.append(title, sub);
    row.append(meta);
    if (snap.id === payload.headSnapshotId) {
      const badge = document.createElement('span');
      badge.className = 'head-badge';
      setText(badge, 'HEAD');
      row.append(badge);
    }
    const checkoutBtn = document.createElement('button');
    checkoutBtn.type = 'button';
    setText(checkoutBtn, 'Checkout');
    checkoutBtn.addEventListener('click', () => {
      void openCheckout(snap.id);
    });
    item.append(row, checkoutBtn);
    snapshotList.append(item);
  }
}

function previewKind(path) {
  if (isImage(path)) return 'img';
  if (isAudio(path)) return 'audio';
  if (isVideo(path)) return 'video';
  return null;
}

function miniPreview(url, path) {
  const kind = previewKind(path);
  if (!kind || !url) {
    return null;
  }
  if (kind === 'img') {
    const img = document.createElement('img');
    img.src = url;
    img.alt = path;
    return img;
  }
  return mediaEl(kind, url, path);
}

function labeledPreview(url, path, caption) {
  const media = miniPreview(url, path);
  if (!media) {
    return null;
  }
  const wrap = document.createElement('div');
  wrap.className = 'diff-preview';
  const label = document.createElement('div');
  label.className = 'diff-preview-label';
  setText(label, caption);
  wrap.append(label, media);
  return wrap;
}

function renderDiffs() {
  const checkout = state.checkout;
  clear(diffList);
  if (!checkout) {
    return;
  }
  for (const row of checkout.rows) {
    const item = document.createElement('li');
    const left = document.createElement('div');
    const title = document.createElement('div');
    setText(title, `${row.status}  ${row.path}`);
    left.append(title);
    const previews = document.createElement('div');
    previews.className = 'diff-previews';
    const current = labeledPreview(row.currentPreviewUrl, row.path, 'Current');
    const target = labeledPreview(row.targetPreviewUrl, row.path, 'Snapshot');
    if (current) {
      previews.append(current);
    }
    if (target) {
      previews.append(target);
    }
    if (previews.childNodes.length > 0) {
      left.append(previews);
    }
    item.append(left);
    if (row.status === 'only_current' || row.status === 'modified') {
      const label = document.createElement('label');
      label.className = 'inline';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = row.keepCurrent;
      box.addEventListener('change', () => {
        row.keepCurrent = box.checked;
        checkout.exactAlign = checkout.rows.every((entry) => !entry.keepCurrent);
      });
      const caption = document.createElement('span');
      setText(caption, row.status === 'only_current' ? 'Keep' : 'Keep current');
      label.append(box, caption);
      item.append(label);
    }
    diffList.append(item);
  }
}

function targetAssetsFromCheckout(checkout) {
  const targetAssets = { ...checkout.target.assets };
  for (const row of checkout.rows) {
    if (
      (row.status === 'only_current' || row.status === 'modified') &&
      row.keepCurrent &&
      row.currentDigest
    ) {
      targetAssets[row.path] = row.currentDigest;
    }
  }
  return targetAssets;
}

async function openCheckout(snapId) {
  const diff = await api(
    `/api/projects/${encodeURIComponent(state.projectId)}/snapshots/${encodeURIComponent(snapId)}/diff`,
  );
  state.checkout = {
    targetSnapId: snapId,
    target: diff.target,
    dirty: diff.dirty,
    exactAlign: true,
    rows: (diff.diffs ?? [])
      .filter((entry) => entry.status !== 'unchanged')
      .map((entry) => ({
        ...entry,
        keepCurrent: false,
      })),
  };
  setText(checkoutTitle, `Checkout ${snapId}`);
  checkoutDirty.hidden = !diff.dirty;
  checkoutForce.checked = false;
  renderDiffs();
  checkoutModal.hidden = false;
}

function closeCheckout() {
  checkoutModal.hidden = true;
  state.checkout = null;
  clear(diffList);
}

function clearProjectWorkspace() {
  closeRunStream();
  state.runId = null;
  state.running = false;
  state.projectLoaded = false;
  state.selectedShotId = null;
  state.lastBaseSnapshotId = null;
  if (typeof storyboardPlayer.pause === 'function') {
    try {
      storyboardPlayer.pause();
    } catch {
      // ignore pause errors
    }
  }
  storyboardPlayer.removeAttribute('src');
  storyboardPlayer.removeAttribute('data-final-url');
  if (typeof storyboardPlayer.load === 'function') {
    try {
      storyboardPlayer.load();
    } catch {
      // ignore load errors
    }
  }
  renderStoryboard(null);
  clear(stageList);
  clear(outputChecks);
  clear(fileList);
  clear(filePreview);
  clear(snapshotList);
  setText(progressMeta, 'Select a project.');
  editRollbackRow.hidden = true;
  setText(editRollbackLabel, '');
  setText(runLog, '');
  setText(editLog, '');
  editLog.hidden = true;
  clearEditPreview();
  closeCheckout();
  syncProjectActionButtons();
}

async function refreshAll(seq = ++state.loadSeq) {
  if (!state.projectId) {
    clearProjectWorkspace();
    return;
  }
  const projectId = state.projectId;
  const [view, filesBody, snaps, sb] = await Promise.all([
    api(`/api/projects/${encodeURIComponent(projectId)}`),
    api(`/api/projects/${encodeURIComponent(projectId)}/files`),
    api(`/api/projects/${encodeURIComponent(projectId)}/snapshots`),
    api(`/api/projects/${encodeURIComponent(projectId)}/storyboard`).catch(() => null),
  ]);
  if (seq !== state.loadSeq || state.projectId !== projectId) {
    return;
  }
  renderStages(view);
  renderFiles(filesBody.files ?? []);
  renderSnapshots(snaps);
  renderStoryboard(sb);
  state.projectLoaded = true;
  syncProjectActionButtons();
}

async function boot() {
  const seq = ++state.loadSeq;
  state.projectLoaded = false;
  syncProjectActionButtons();
  try {
    const result = await loadConfigAndProjects(seq);
    if (!result || seq !== state.loadSeq) {
      return;
    }
    if (result.empty) {
      clearProjectWorkspace();
      showBanner(EMPTY_PROJECTS_BANNER);
      return;
    }
    await refreshAll(seq);
    if (seq !== state.loadSeq) {
      return;
    }
    showBanner('');
  } catch (err) {
    if (seq !== state.loadSeq) {
      return;
    }
    state.projectLoaded = false;
    syncProjectActionButtons();
    showBanner(err instanceof Error ? err.message : String(err));
  }
}

projectSelect.addEventListener('change', () => {
  const seq = ++state.loadSeq;
  state.projectId = projectSelect.value;
  state.projectLoaded = false;
  state.selectedShotId = null;
  state.lastBaseSnapshotId = null;
  editRollbackRow.hidden = true;
  clearEditPreview();
  if (!state.projectId) {
    clearProjectWorkspace();
    showBanner(EMPTY_PROJECTS_BANNER);
    return;
  }
  syncProjectActionButtons();
  void refreshAll(seq)
    .then(() => {
      if (seq === state.loadSeq) {
        showBanner('');
      }
    })
    .catch((err) => {
      if (seq === state.loadSeq) {
        state.projectLoaded = false;
        syncProjectActionButtons();
        showBanner(err instanceof Error ? err.message : String(err));
      }
    });
});

editClearSelection.addEventListener('click', () => {
  state.selectedShotId = null;
  clearEditPreview();
  renderStoryboard(state.storyboard);
});

editInstruction.addEventListener('input', () => {
  if (state.editPreview) {
    clearEditPreview();
  }
});

editReviewBudgetBtn.addEventListener('click', () => {
  editForm.requestSubmit();
});

editForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void (async () => {
    if (!state.projectId || !state.projectLoaded || state.running) return;
    try {
      const preview = await api(
        `/api/projects/${encodeURIComponent(state.projectId)}/edits/preview`,
        {
          method: 'POST',
          body: JSON.stringify({
            instruction: editInstruction.value,
            ...(state.selectedShotId ? { selectedShotId: state.selectedShotId } : {}),
          }),
        },
      );
      renderEditPreview(preview);
      showBanner('');
    } catch (err) {
      clearEditPreview();
      if (err && typeof err === 'object' && (err.code === 'BUDGET_EXCEEDED' || err.code === 'PRICE_UNKNOWN' || err.code === 'RECONCILIATION_REQUIRED')) {
        showRefusalBox(err);
      } else {
        showBanner(err instanceof Error ? err.message : String(err));
      }
    }
  })();
});

editCancelBtn.addEventListener('click', () => {
  void (async () => {
    const preview = state.editPreview;
    clearEditPreview();
    if (!preview || !state.projectId) return;
    try {
      await api(
        `/api/projects/${encodeURIComponent(state.projectId)}/edits/${encodeURIComponent(preview.previewId)}/cancel`,
        { method: 'POST', body: JSON.stringify({}) },
      );
    } catch {
      // Ignore cancel errors on already-expired previews.
    }
  })();
});

editConfirmBtn.addEventListener('click', () => {
  void (async () => {
    const preview = state.editPreview;
    if (!preview || !state.projectId || !state.projectLoaded || state.running) return;
    closeRunStream();
    editLog.hidden = false;
    setText(editLog, '');
    try {
      const created = await api(
        `/api/projects/${encodeURIComponent(state.projectId)}/edits/confirm`,
        {
          method: 'POST',
          body: JSON.stringify({ previewId: preview.previewId }),
        },
      );
      state.runId = created.runId;
      setRunning(true);
      const source = new EventSource(
        `/api/projects/${encodeURIComponent(state.projectId)}/runs/${encodeURIComponent(created.runId)}/events`,
      );
      state.eventSource = source;
      source.addEventListener('chunk', (event) => {
        if (state.eventSource !== source || !state.projectId) return;
        const payload = JSON.parse(event.data);
        editLog.append(payload.text ?? '');
        editLog.scrollTop = editLog.scrollHeight;
      });
      source.addEventListener('done', (event) => {
        if (state.eventSource !== source || !state.projectId) return;
        const payload = JSON.parse(event.data);
        const result = payload.result || payload;
        editLog.append(`\n[done] snapshot=${result.snapshot?.id ?? '(none)'}\n`);
        state.runId = null;
        setRunning(false);
        closeRunStream();
        clearEditPreview();
        if (result.baseSnapshotId) {
          state.lastBaseSnapshotId = result.baseSnapshotId;
          setText(editRollbackLabel, `Base snapshot before edit: ${result.baseSnapshotId}`);
          editRollbackRow.hidden = false;
          syncProjectActionButtons();
        }
        showBanner('');
        void refreshAll();
      });
      source.addEventListener('error', (event) => {
        if (state.eventSource !== source || !state.projectId) return;
        if (event instanceof MessageEvent && event.data) {
          const payload = JSON.parse(event.data);
          editLog.append(`\n[error] ${payload.code ? `${payload.code}: ` : ''}${payload.message}\n`);
          if (
            payload.code === 'BUDGET_EXCEEDED' ||
            payload.code === 'PRICE_UNKNOWN' ||
            payload.code === 'RECONCILIATION_REQUIRED' ||
            payload.code === 'STALE_PLAN'
          ) {
            if (payload.code === 'STALE_PLAN') {
              clearEditPreview({ keepRefusal: true });
            }
            showRefusalBox(payload);
          } else {
            showBanner(payload.message || 'Incremental edit failed.');
          }
        }
        state.runId = null;
        setRunning(false);
        closeRunStream();
      });
    } catch (err) {
      state.runId = null;
      setRunning(false);
      if (
        err &&
        typeof err === 'object' &&
        (err.code === 'BUDGET_EXCEEDED' ||
          err.code === 'PRICE_UNKNOWN' ||
          err.code === 'RECONCILIATION_REQUIRED' ||
          err.code === 'STALE_PLAN')
      ) {
        if (err.code === 'STALE_PLAN') {
          clearEditPreview({ keepRefusal: true });
        }
        showRefusalBox(err);
      } else {
        showBanner(err instanceof Error ? err.message : String(err));
      }
    }
  })();
});

editRollbackBtn.addEventListener('click', () => {
  if (!state.projectId || !state.projectLoaded || !state.lastBaseSnapshotId) return;
  void openCheckout(state.lastBaseSnapshotId);
});

refreshBtn.addEventListener('click', () => {
  void boot();
});

snapForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void (async () => {
    if (!state.projectId || !state.projectLoaded || state.running) return;
    try {
      await api(`/api/projects/${encodeURIComponent(state.projectId)}/snap`, {
        method: 'POST',
        body: JSON.stringify({ label: snapLabel.value }),
      });
      snapLabel.value = '';
      await refreshAll();
      showBanner('');
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err));
    }
  })();
});

nextBtn.addEventListener('click', () => {
  void (async () => {
    if (!state.projectId || !state.projectLoaded || state.running) return;
    try {
      await api(`/api/projects/${encodeURIComponent(state.projectId)}/next`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      await refreshAll();
      showBanner('');
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err));
    }
  })();
});

runBtn.addEventListener('click', () => {
  void (async () => {
    if (!state.projectId || !state.projectLoaded || state.running) return;
    closeRunStream();
    setText(runLog, '');
    try {
      const created = await api(`/api/projects/${encodeURIComponent(state.projectId)}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          instruction: instructionEl.value,
          agent: agentSelect.value,
        }),
      });
      state.runId = created.runId;
      setRunning(true);
      const source = new EventSource(
        `/api/projects/${encodeURIComponent(state.projectId)}/runs/${encodeURIComponent(created.runId)}/events`,
      );
      state.eventSource = source;
      source.addEventListener('chunk', (event) => {
        if (state.eventSource !== source || !state.projectId) return;
        const payload = JSON.parse(event.data);
        appendLog(payload.text ?? '');
      });
      source.addEventListener('done', (event) => {
        if (state.eventSource !== source || !state.projectId) return;
        const payload = JSON.parse(event.data);
        appendLog(
          payload.timedOut
            ? `\n[timed out stage=${payload.currentStage} exit=${payload.exitCode}]\n`
            : `\n[done exit=${payload.exitCode} aborted=${payload.aborted} stage=${payload.currentStage} autoAdvanced=${payload.autoAdvanced}]\n`,
        );
        const missing = (payload.outputs?.checks ?? [])
          .filter((check) => check.missing)
          .map((check) => check.pattern);
        if (payload.timedOut) {
          showBanner(`Stage "${payload.currentStage}" timed out. Stage and HEAD remain unchanged.`);
        } else if (missing.length > 0) {
          showBanner(
            `Stage "${payload.currentStage}" is missing outputs:\n${missing.map((item) => `- ${item}`).join('\n')}`,
          );
        } else {
          showBanner('');
        }
        state.runId = null;
        setRunning(false);
        closeRunStream();
        void refreshAll();
      });
      source.addEventListener('error', (event) => {
        if (state.eventSource !== source || !state.projectId) return;
        if (event instanceof MessageEvent && event.data) {
          const payload = JSON.parse(event.data);
          appendLog(`\n[error] ${payload.message}\n`);
        }
        state.runId = null;
        setRunning(false);
        closeRunStream();
      });
    } catch (err) {
      state.runId = null;
      setRunning(false);
      showBanner(err instanceof Error ? err.message : String(err));
    }
  })();
});

abortBtn.addEventListener('click', () => {
  void (async () => {
    if (!state.projectId || !state.runId) {
      return;
    }
    try {
      await api(
        `/api/projects/${encodeURIComponent(state.projectId)}/runs/${encodeURIComponent(state.runId)}/abort`,
        { method: 'POST', body: JSON.stringify({}) },
      );
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err));
    }
  })();
});

exactAlignBtn.addEventListener('click', () => {
  if (!state.checkout) {
    return;
  }
  for (const row of state.checkout.rows) {
    row.keepCurrent = false;
  }
  state.checkout.exactAlign = true;
  renderDiffs();
});

checkoutCancel.addEventListener('click', () => {
  closeCheckout();
});

checkoutConfirm.addEventListener('click', () => {
  void (async () => {
    const checkout = state.checkout;
    if (!checkout || !state.projectId) {
      return;
    }
    try {
      await api(`/api/projects/${encodeURIComponent(state.projectId)}/checkout`, {
        method: 'POST',
        body: JSON.stringify({
          targetSnapId: checkout.targetSnapId,
          targetAssets: targetAssetsFromCheckout(checkout),
          force: checkoutForce.checked,
        }),
      });
      closeCheckout();
      clearEditPreview();
      editRollbackRow.hidden = true;
      state.lastBaseSnapshotId = null;
      await refreshAll();
      showBanner('');
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err));
    }
  })();
});

syncProjectActionButtons();
void boot();
