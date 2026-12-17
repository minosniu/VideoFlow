const projectSelect = document.querySelector('#project-select');
const refreshBtn = document.querySelector('#refresh-btn');
const statusBanner = document.querySelector('#status-banner');
const progressMeta = document.querySelector('#progress-meta');
const stageList = document.querySelector('#stage-list');
const outputChecks = document.querySelector('#output-checks');
const snapForm = document.querySelector('#snap-form');
const snapLabel = document.querySelector('#snap-label');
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

const state = {
  projectId: '',
  runId: null,
  eventSource: null,
  checkout: null,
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
    const message = data && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
    throw new Error(message);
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

function setRunning(running) {
  runBtn.disabled = running;
  abortBtn.disabled = !running;
  nextBtn.disabled = running;
}

async function loadConfigAndProjects() {
  const [config, projectsBody] = await Promise.all([
    api('/api/config'),
    api('/api/projects'),
  ]);
  clear(agentSelect);
  for (const name of config.agents) {
    const option = document.createElement('option');
    option.value = name;
    setText(option, name);
    if (name === config.defaultAgent) {
      option.selected = true;
    }
    agentSelect.append(option);
  }

  const projects = projectsBody.projects ?? [];
  const previous = state.projectId;
  clear(projectSelect);
  if (projects.length === 0) {
    const option = document.createElement('option');
    option.value = '';
    setText(option, 'No projects');
    projectSelect.append(option);
    state.projectId = '';
    return;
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
  state.projectId = exists ? preferred : projects[0].id;
  projectSelect.value = state.projectId;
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

async function refreshAll() {
  if (!state.projectId) {
    clear(stageList);
    clear(outputChecks);
    clear(fileList);
    clear(snapshotList);
    setText(progressMeta, 'Select a project.');
    return;
  }
  const projectId = state.projectId;
  const [view, filesBody, snaps] = await Promise.all([
    api(`/api/projects/${encodeURIComponent(projectId)}`),
    api(`/api/projects/${encodeURIComponent(projectId)}/files`),
    api(`/api/projects/${encodeURIComponent(projectId)}/snapshots`),
  ]);
  renderStages(view);
  renderFiles(filesBody.files ?? []);
  renderSnapshots(snaps);
}

async function boot() {
  try {
    await loadConfigAndProjects();
    await refreshAll();
    showBanner('');
  } catch (err) {
    showBanner(err instanceof Error ? err.message : String(err));
  }
}

projectSelect.addEventListener('change', () => {
  state.projectId = projectSelect.value;
  void refreshAll();
});

refreshBtn.addEventListener('click', () => {
  void boot();
});

snapForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void (async () => {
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
        const payload = JSON.parse(event.data);
        appendLog(payload.text ?? '');
      });
      source.addEventListener('done', (event) => {
        const payload = JSON.parse(event.data);
        appendLog(
          `\n[done exit=${payload.exitCode} aborted=${payload.aborted} stage=${payload.currentStage} autoAdvanced=${payload.autoAdvanced}]\n`,
        );
        const missing = (payload.outputs?.checks ?? [])
          .filter((check) => check.missing)
          .map((check) => check.pattern);
        if (missing.length > 0) {
          showBanner(
            `Stage "${payload.currentStage}" is missing outputs:\n${missing.map((item) => `- ${item}`).join('\n')}`,
          );
        } else {
          showBanner('');
        }
        setRunning(false);
        closeRunStream();
        void refreshAll();
      });
      source.addEventListener('error', (event) => {
        if (event instanceof MessageEvent && event.data) {
          const payload = JSON.parse(event.data);
          appendLog(`\n[error] ${payload.message}\n`);
        }
        setRunning(false);
        closeRunStream();
      });
    } catch (err) {
      setRunning(false);
      showBanner(err instanceof Error ? err.message : String(err));
    }
  })();
});

abortBtn.addEventListener('click', () => {
  void (async () => {
    if (!state.runId) {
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
    if (!checkout) {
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
      await refreshAll();
      showBanner('');
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err));
    }
  })();
});

void boot();
