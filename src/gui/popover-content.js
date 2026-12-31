function createEl(doc, tag, attrs = {}, text = '') {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else node.setAttribute(k, String(v));
  }
  if (text) node.textContent = text;
  return node;
}

export function renderPopoverContent({
  titleEl,
  bodyEl,
  addBtn,
  cmpBtn,
  asset,
  sha,
  headSha,
  compareBlocked,
  isCurrent,
  mediaUrl,
  t,
  compareButtonState,
  stopMedia,
  doc = globalThis.document,
}) {
  if (addBtn) {
    if (asset.kind === 'video') {
      addBtn.hidden = false;
      addBtn.disabled = !asset.localAvailable;
      addBtn.dataset.sha = sha;
      addBtn.dataset.path = asset.path;
      addBtn.dataset.oid = asset.oid;
    } else {
      addBtn.hidden = true;
      addBtn.disabled = false;
      delete addBtn.dataset.sha;
      delete addBtn.dataset.path;
      delete addBtn.dataset.oid;
    }
  }

  if (cmpBtn) {
    const isHead = Boolean(headSha && sha === headSha);
    const cmpState = compareButtonState({ isHead, headSha, asset });
    if (cmpState === 'hidden') {
      cmpBtn.hidden = true;
      cmpBtn.disabled = false;
      cmpBtn.removeAttribute('title');
      cmpBtn._compareAsset = null;
    } else {
      cmpBtn.hidden = false;
      cmpBtn.disabled = cmpState === 'disabled-missing' || compareBlocked;
      if (cmpState === 'disabled-missing') {
        cmpBtn.title = t('grid.compareMissing');
      } else if (compareBlocked) {
        cmpBtn.title = t('grid.compareHeadChanged');
      } else {
        cmpBtn.removeAttribute('title');
      }
      cmpBtn._compareAsset = asset;
    }
  }

  titleEl.textContent = asset.path;
  stopMedia();
  bodyEl.replaceChildren();

  if (!asset.localAvailable) {
    bodyEl.append(createEl(doc, 'div', { class: 'banner error' }, t('preview.missingObject')));
  } else if (asset.kind === 'other') {
    bodyEl.append(createEl(doc, 'div', { class: 'banner' }, t('preview.unsupported')));
  } else if (!isCurrent()) {
    return false;
  } else {
    const src = mediaUrl(sha, asset.path, asset.oid);
    if (asset.kind === 'image') {
      bodyEl.append(createEl(doc, 'img', { src, alt: asset.path }));
    } else if (asset.kind === 'video') {
      bodyEl.append(createEl(doc, 'video', { src, controls: '', preload: 'metadata' }));
    } else if (asset.kind === 'audio') {
      bodyEl.append(createEl(doc, 'audio', { src, controls: '', preload: 'metadata' }));
    }
  }
  return true;
}
