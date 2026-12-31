export function createToast(el, { durationMs = 3500 } = {}) {
  let toastTimer = null;
  function show(message, kind = 'ok') {
    if (!el) return;
    el.textContent = message;
    el.className = kind;
    el.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.style.display = 'none';
    }, durationMs);
  }
  return { show };
}
