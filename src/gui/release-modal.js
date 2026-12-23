import { createReleaseState, normalizeTagInput, releaseErrorText } from './release-state.js';

export function initReleaseModal(deps) {
  const {
    $,
    el,
    t,
    api,
    showToast,
    getContext,
    loadSnapshots,
    loadReleases,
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

  function setReleaseBusy(busy) {
    releaseConfirmBtn.disabled = busy;
    releaseOpenBtn.disabled = busy;
  }

  async function refreshAfterRelease(tag, sha) {
    setReleaseBusy(true);
    try {
      const ctx = getContext();
      const results = await Promise.allSettled([
        loadSnapshots(ctx.selectedSha, { strict: true }),
        loadReleases({ strict: true }),
      ]);
      renderGraph();
      drawGraphSvg();
      const failed = results.some((r) => r.status === 'rejected');
      if (failed) {
        if (releaseDialog.open) releaseDialog.close();
        releaseBannerEl.innerHTML = '';
        const retryBtn = el('button', { type: 'button', style: 'margin-left:8px;' }, t('release.retryRefresh'));
        retryBtn.addEventListener('click', () => { refreshAfterRelease(tag, sha); });
        const banner = el('div', { class: 'banner warn' }, t('release.refreshFailed', { tag }));
        banner.append(retryBtn);
        releaseBannerEl.append(banner);
        return;
      }
      releaseBannerEl.innerHTML = '';
      if (releaseDialog.open) releaseDialog.close();
      showToast(t('release.ok', { tag, sha: sha.slice(0, 7) }), 'ok');
    } finally {
      setReleaseBusy(false);
    }
  }

  releaseOpenBtn.addEventListener('click', () => {
    const ctx = getContext();
    releaseSha = ctx.selectedSha || ctx.headSha || '';
    state.open(releaseSha);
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
