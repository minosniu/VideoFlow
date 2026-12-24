export function cartButtonState({ checkedCount = 0, hasMissing = false, readOnly = false } = {}) {
  const disabled = Boolean(readOnly) || checkedCount === 0;
  return {
    applyDisabled: disabled || Boolean(hasMissing),
    saveDisabled: disabled,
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
