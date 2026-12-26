export function cartButtonState({
  checkedCount = 0,
  checkedDropCount = 0,
  checkedReplaceCount = 0,
  hasMissing = false,
  invalidDropCount = 0,
  readOnly = false,
} = {}) {
  const ro = Boolean(readOnly);
  const missing = Boolean(hasMissing);
  const invalidDrops = Number(invalidDropCount) > 0;
  const hasReplaceOrDrop = Number(checkedDropCount) > 0 || Number(checkedReplaceCount) > 0;
  const totalChecked = Number(checkedCount) + Number(checkedDropCount) + Number(checkedReplaceCount);

  let applyDisabledReason;
  if (ro) {
    applyDisabledReason = 'READ_ONLY';
  } else if (hasReplaceOrDrop) {
    applyDisabledReason = 'HAS_REPLACE_OR_DROP';
  } else if (Number(checkedCount) === 0) {
    applyDisabledReason = 'EMPTY';
  } else if (missing) {
    applyDisabledReason = 'MISSING';
  }
  const applyDisabled = applyDisabledReason !== undefined;

  let saveDisabledReason;
  if (ro) {
    saveDisabledReason = 'READ_ONLY';
  } else if (invalidDrops) {
    saveDisabledReason = 'INVALID_DROP';
  } else if (totalChecked === 0) {
    saveDisabledReason = 'EMPTY';
  } else if (missing) {
    saveDisabledReason = 'MISSING';
  }

  if (saveDisabledReason !== undefined) {
    return {
      applyDisabled,
      ...(applyDisabledReason === 'HAS_REPLACE_OR_DROP' ? { applyDisabledReason } : {}),
      saveDisabled: true,
      saveDisabledReason,
    };
  }
  return {
    applyDisabled,
    ...(applyDisabledReason === 'HAS_REPLACE_OR_DROP' ? { applyDisabledReason } : {}),
    saveDisabled: false,
  };
}

export function assetRowActions({
  isHead = false,
  diffStatus,
  baseOid,
  oid,
  localAvailable = true,
  readOnly = false,
} = {}) {
  if (isHead) {
    return { canDrop: !readOnly, canAdd: false, canReplace: false, canCopy: false, label: null };
  }
  if (!localAvailable) {
    return { canDrop: false, canAdd: false, canReplace: false, canCopy: false, label: 'missingLocal' };
  }
  if (diffStatus === 'same' || (baseOid && oid && baseOid === oid)) {
    return { canDrop: false, canAdd: false, canReplace: false, canCopy: false, label: 'inUse' };
  }
  if (diffStatus === 'modified') {
    return { canDrop: false, canAdd: false, canReplace: !readOnly, canCopy: !readOnly, label: null };
  }
  if (diffStatus === 'only_in_target') {
    return { canDrop: false, canAdd: !readOnly, canReplace: false, canCopy: false, label: null };
  }
  return { canDrop: false, canAdd: !readOnly, canReplace: false, canCopy: false, label: null };
}

export function filterAssets(assets, { query = '', kind = 'all', diff = 'all', collapsed = null } = {}) {
  const list = Array.isArray(assets) ? assets : [];
  const q = String(query || '').trim().toLowerCase();
  const collapsedSet = collapsed instanceof Set ? collapsed : new Set(Array.isArray(collapsed) ? collapsed : []);
  const dirs = new Set();
  const rows = [];
  for (const a of list) {
    if (!a || typeof a.path !== 'string') continue;
    const slash = a.path.lastIndexOf('/');
    const dir = slash >= 0 ? a.path.slice(0, slash) : '';
    if (q && !a.path.toLowerCase().includes(q)) continue;
    if (kind && kind !== 'all' && a.kind !== kind) continue;
    if (diff && diff !== 'all' && a.diffStatus !== diff) continue;
    if (dir) dirs.add(dir);
    if (dir && collapsedSet.has(dir)) continue;
    rows.push(a);
  }
  return { rows, dirs: [...dirs], hits: rows.length, total: list.length };
}

export function releaseModalView(readOnly) {
  const ro = Boolean(readOnly);
  return {
    buttonKey: ro ? 'release.previewButton' : 'release.button',
    showInputs: !ro,
    showConfirm: !ro,
  };
}

export function canCheckout(readOnly) {
  return !Boolean(readOnly);
}
