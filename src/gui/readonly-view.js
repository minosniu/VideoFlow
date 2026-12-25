export function cartButtonState({
  checkedCount = 0,
  checkedDropCount = 0,
  hasMissing = false,
  invalidDropCount = 0,
  readOnly = false,
} = {}) {
  const ro = Boolean(readOnly);
  const missing = Boolean(hasMissing);
  const invalidDrops = Number(invalidDropCount) > 0;
  const totalChecked = Number(checkedCount) + Number(checkedDropCount);

  const applyDisabled = ro || Number(checkedCount) === 0 || missing;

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
      saveDisabled: true,
      saveDisabledReason,
    };
  }
  return {
    applyDisabled,
    saveDisabled: false,
  };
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
