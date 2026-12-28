export function shouldShowMainlineHint({ commitCount = 0, effectiveFilter, mainlineConfirmed } = {}) {
  return commitCount > 0 && effectiveFilter === 'all' && !mainlineConfirmed;
}

export function shouldAutoSelectHead({ snapshotsLength = 0, selectedSha, headSha } = {}) {
  return snapshotsLength > 0 && !selectedSha && Boolean(headSha);
}

export function releaseButtonState({ selectedSha, readOnly } = {}) {
  return { disabled: !selectedSha, labelKey: readOnly ? 'release.previewButton' : 'release.button' };
}

export function headStatusText({ shortSha, branch, unbornLabel } = {}) {
  if (shortSha) return `${branch || 'DETACHED'}@${shortSha}`;
  if (branch) return `${branch} (${unbornLabel})`;
  return '';
}
