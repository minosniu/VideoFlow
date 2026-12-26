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

export function buildCompareView(resp, { aSha, bSha } = {}) {
  const targetAssets = Array.isArray(resp?.allAssets) ? resp.allAssets : [];
  const onlyInBase = Array.isArray(resp?.onlyInBase) ? resp.onlyInBase : [];
  const targetInvalid = Array.isArray(resp?.invalid) ? resp.invalid : [];
  const baseInvalid = Array.isArray(resp?.baseInvalid) ? resp.baseInvalid : [];

  const invalid = [];
  const invalidPaths = new Set();
  for (const inv of baseInvalid) {
    if (!inv || typeof inv.path !== 'string') continue;
    invalidPaths.add(inv.path);
    invalid.push({ path: inv.path, side: 'A', sha: aSha ?? null, reason: inv.reason });
  }
  for (const inv of targetInvalid) {
    if (!inv || typeof inv.path !== 'string') continue;
    invalidPaths.add(inv.path);
    invalid.push({ path: inv.path, side: 'B', sha: bSha ?? resp?.sha ?? null, reason: inv.reason });
  }

  const counts = { added: 0, deleted: 0, modified: 0, same: 0 };
  const rows = [];

  for (const a of targetAssets) {
    if (!a || typeof a.path !== 'string' || invalidPaths.has(a.path)) continue;
    const diffStatus = a.diffStatus ?? 'same';
    const row = {
      ...a,
      sha: bSha ?? resp?.sha ?? null,
      diffStatus,
      ...(diffStatus === 'modified'
        ? {
            base: {
              sha: aSha ?? null,
              oid: a.baseOid,
              size: a.baseSize,
              localAvailable: a.baseLocalAvailable !== false,
            },
          }
        : {}),
    };
    rows.push(row);
    if (diffStatus === 'only_in_target') counts.added += 1;
    else if (diffStatus === 'modified') counts.modified += 1;
    else counts.same += 1;
  }

  for (const a of onlyInBase) {
    if (!a || typeof a.path !== 'string' || invalidPaths.has(a.path)) continue;
    rows.push({
      ...a,
      sha: aSha ?? null,
      diffStatus: 'only_in_base',
    });
    counts.deleted += 1;
  }

  return { rows, invalid, counts };
}

export function filterAssets(
  assets,
  { query = '', kind = 'all', diff = 'all', collapsed = null, showSame = true } = {},
) {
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
    if (!showSame && diff !== 'same' && a.diffStatus === 'same') continue;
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

export function headTargetActions({ source, head, readOnly = false } = {}) {
  const noWrite = { canDrop: false, canAdd: false, canReplace: false, canCopy: false };
  if (readOnly) {
    return { ...noWrite, label: null, disabledReason: 'READ_ONLY' };
  }
  if (!head || !head.sha || head.status !== 'ok') {
    return { ...noWrite, label: null, disabledReason: 'HEAD_UNKNOWN' };
  }
  if (!source || source.localAvailable === false) {
    return { ...noWrite, label: 'missingLocal', disabledReason: 'MISSING_LOCAL' };
  }
  if (head.invalid && head.invalid.has(source.path)) {
    return { ...noWrite, label: null, disabledReason: 'TARGET_INVALID' };
  }
  if (source.sha === head.sha) {
    return { canDrop: true, canAdd: false, canReplace: false, canCopy: false, label: null, disabledReason: null };
  }
  const hAsset = head.assets ? head.assets.get(source.path) : undefined;
  if (!hAsset) {
    return { canDrop: false, canAdd: true, canReplace: false, canCopy: false, label: null, disabledReason: null };
  }
  if (hAsset.oid !== source.oid) {
    return {
      canDrop: false,
      canAdd: false,
      canReplace: true,
      canCopy: true,
      label: null,
      disabledReason: null,
      target: {
        headSha: head.sha,
        expectedOid: hAsset.oid,
        oldSize: hAsset.size ?? 0,
      },
    };
  }
  return { ...noWrite, label: 'inUse', disabledReason: 'IN_USE' };
}

export async function ensureHeadUnchanged(getRevision, expectedHeadSha) {
  if (!expectedHeadSha) return { ok: false, reason: 'HEAD_EMPTY' };
  try {
    const rev = await getRevision();
    if (!rev || typeof rev.headSha !== 'string' || !rev.headSha) {
      return { ok: false, reason: 'REVISION_FAILED' };
    }
    if (rev.headSha !== expectedHeadSha) {
      return { ok: false, reason: 'HEAD_CHANGED', headSha: rev.headSha };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'REVISION_FAILED' };
  }
}

export function canCheckout(readOnly) {
  return !Boolean(readOnly);
}
