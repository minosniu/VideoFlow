import {
  createReleaseState,
  normalizeTagInput,
  releaseErrorText,
  summarizePreview,
} from './release-state.js';

export function initReleaseModal(deps) {
  const {
    $,
    el,
    t,
    api,
    showToast,
    getContext,
    refreshGraph,
    renderGraph,
    drawGraphSvg,
  } = deps;

  const state = createReleaseState();
  let releaseSha = '';
  const releaseDialog = $('release-dialog');
  const releaseTagInput = $('release-tag');
  const releaseMsgInput = $('release-message');
  const releaseErrorEl = $('release-error');
  const releaseConfirmBtn = $('release-confirm');
  const releaseOpenBtn = $('btn-release');
  const releaseBannerEl = $('release-banner');
  const releasePreviewEl = $('release-preview');

  function renderPreviewLoading() {
    if (!releasePreviewEl) return;
    releasePreviewEl.replaceChildren();
    releasePreviewEl.append(el('div', { class: 'muted' }, t('release.preview.loading')));
  }

  function renderPreviewUnavailable() {
    if (!releasePreviewEl) return;
    releasePreviewEl.replaceChildren();
    releasePreviewEl.append(el('div', { class: 'banner warn' }, t('release.preview.unavailable')));
  }

  function renderPreviewData(data) {
    if (!releasePreviewEl) return;
    const s = summarizePreview(data);
    releasePreviewEl.replaceChildren();
    const box = el('div', { class: 'banner' });
    const baseText = s.baseTags.length > 0
      ? t('release.preview.base', { tags: s.baseTags.join(', ') })
      : t('release.preview.noBase');
    box.append(el('div', { class: 'muted' }, baseText));
    if (s.multipleBaselines) {
      box.append(el('div', { class: 'muted' }, t('release.preview.multiBase')));
    }
    box.append(el('div', {}, t('release.preview.summary', s.counts)));
    if (s.missingCount > 0) {
      const warnParts = [t('release.preview.missingObjects', { count: s.missingCount })];
      if (s.sizeMismatchCount > 0) {
        warnParts.push(t('release.preview.sizeMismatch', { count: s.sizeMismatchCount }));
      }
      box.append(el('div', { class: 'banner warn', style: 'margin-top:6px;margin-bottom:0;' }, warnParts.join(' ')));
    }
    releasePreviewEl.append(box);
  }

  async function loadReleasePreview(sha) {
    const { seq, signal } = state.open(sha);
    renderPreviewLoading();
    try {
      const res = await api.getReleasePreview(sha, { signal });
      if (!res.ok) {
        if (state.failPreview(seq, new Error(`HTTP ${res.status}`))) {
          renderPreviewUnavailable();
        }
        return;
      }
      const data = await res.json();
      if (state.acceptPreview(seq, data)) {
        renderPreviewData(data);
      }
    } catch (err) {
      if (state.failPreview(seq, err)) {
        renderPreviewUnavailable();
      }
    }
  }

  function setReleaseBusy(busy) {
    const ctx = getContext();
    releaseConfirmBtn.disabled = busy || Boolean(ctx && ctx.readOnly);
    releaseOpenBtn.disabled = busy;
  }

  async function refreshAfterRelease(tag, sha) {
    setReleaseBusy(true);
    try {
      const ctx = getContext();
      const result = await refreshGraph({ selectSha: ctx.selectedSha, strict: true });
      if (!result || result.stale) {
        return;
      }
      if (!result.snapshotsOk || !result.releasesOk) {
        if (releaseDialog.open) releaseDialog.close();
        releaseBannerEl.replaceChildren();
        const retryBtn = el('button', { type: 'button', style: 'margin-left:8px;' }, t('release.retryRefresh'));
        retryBtn.addEventListener('click', () => { refreshAfterRelease(tag, sha); });
        const banner = el('div', { class: 'banner warn' }, t('release.refreshFailed', { tag }));
        banner.append(retryBtn);
        releaseBannerEl.append(banner);
        return;
      }
      releaseBannerEl.replaceChildren();
      if (releaseDialog.open) releaseDialog.close();
      showToast(t('release.ok', { tag, sha: sha.slice(0, 7) }), 'ok');
    } catch {
      if (releaseDialog.open) releaseDialog.close();
      releaseBannerEl.replaceChildren();
      const retryBtn = el('button', { type: 'button', style: 'margin-left:8px;' }, t('release.retryRefresh'));
      retryBtn.addEventListener('click', () => { refreshAfterRelease(tag, sha); });
      const banner = el('div', { class: 'banner warn' }, t('release.refreshFailed', { tag }));
      banner.append(retryBtn);
      releaseBannerEl.append(banner);
    } finally {
      setReleaseBusy(false);
    }
  }

  releaseOpenBtn.addEventListener('click', () => {
    const ctx = getContext();
    releaseSha = ctx.selectedSha || ctx.headSha || '';
    const shortSha = releaseSha.slice(0, 7);
    $('release-target').textContent = t('release.target', { sha: shortSha });
    const existing = (ctx.releaseData && Array.isArray(ctx.releaseData.nodes))
      ? ctx.releaseData.nodes.filter((n) => n.sha === releaseSha).map((n) => n.tag)
      : [];
    const existingWrap = $('release-existing-tags');
    existingWrap.textContent = existing.length > 0
      ? `${t('release.existingTags')}${existing.join(', ')}`
      : t('release.noTags');
    releaseTagInput.value = '';
    releaseMsgInput.value = '';
    releaseErrorEl.textContent = '';
    releaseDialog.showModal();
    releaseTagInput.focus();
    if (releaseSha) {
      void loadReleasePreview(releaseSha);
    } else {
      renderPreviewUnavailable();
    }
  });

  $('release-cancel').addEventListener('click', () => {
    state.close();
    releaseDialog.close();
  });

  releaseDialog.addEventListener('close', () => {
    state.close();
  });

  releaseConfirmBtn.addEventListener('click', async () => {
    const parsed = normalizeTagInput(releaseTagInput.value);
    if (parsed.errorKey) {
      releaseErrorEl.textContent = t(parsed.errorKey);
      return;
    }
    const tag = parsed.tag;
    const message = releaseMsgInput.value;
    releaseErrorEl.textContent = '';
    setReleaseBusy(true);
    try {
      const ctx = getContext();
      const res = await api.postRelease({
        workspaceId: ctx.workspaceId,
        sha: releaseSha,
        tag,
        ...(message ? { message } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        releaseErrorEl.textContent = releaseErrorText(data.code, data.error, t);
        setReleaseBusy(false);
        return;
      }
      await refreshAfterRelease(data.tag || tag, data.sha || releaseSha);
    } catch (err) {
      releaseErrorEl.textContent = err instanceof Error ? err.message : String(err);
      setReleaseBusy(false);
    }
  });

  return { state };
}
