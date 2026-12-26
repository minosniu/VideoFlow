const SUPPORTED_KINDS = new Set(['video', 'audio', 'image']);
const LAYOUT_CAPACITY = { cols: 2, rows: 2, quad: 4 };

export function gridItemId(item) {
  return `${item.sha}\0${item.path}\0${item.oid}`;
}

export function createReviewGrid({ capacity = 4 } = {}) {
  const maxCap = Math.max(1, Number(capacity) || 4);
  const items = [];
  let layout = 'auto';
  let zoomedId = null;
  let focusedId = null;

  function effectiveLayout() {
    if (layout !== 'auto') return layout;
    if (items.length <= 1) return 'single';
    if (items.length === 2) return 'cols';
    return 'quad';
  }

  function disabledLayouts() {
    const disabled = [];
    for (const [name, cap] of Object.entries(LAYOUT_CAPACITY)) {
      if (items.length > cap) disabled.push(name);
    }
    return disabled;
  }

  function maybeFallbackLayout() {
    if (layout !== 'auto' && items.length > (LAYOUT_CAPACITY[layout] ?? maxCap)) {
      layout = 'auto';
    }
  }

  function makeEntry(raw) {
    const id = gridItemId(raw);
    return {
      id,
      sha: raw.sha,
      path: raw.path,
      oid: raw.oid,
      size: raw.size ?? 0,
      kind: raw.kind,
    };
  }

  function add(raw) {
    if (!raw || !SUPPORTED_KINDS.has(raw.kind)) {
      return { ok: false, reason: 'UNSUPPORTED_KIND' };
    }
    const id = gridItemId(raw);
    const existing = items.find((it) => it.id === id);
    if (existing) {
      focusedId = id;
      return { ok: false, id, reason: 'DUPLICATE' };
    }
    if (items.length >= maxCap) {
      return { ok: false, reason: 'FULL' };
    }
    items.push(makeEntry(raw));
    focusedId = id;
    maybeFallbackLayout();
    return { ok: true, id };
  }

  function addMany(rawItems) {
    const list = Array.isArray(rawItems) ? rawItems : [];
    for (const raw of list) {
      if (!raw || !SUPPORTED_KINDS.has(raw.kind)) {
        return { ok: false, addedIds: [], reason: 'UNSUPPORTED_KIND' };
      }
    }
    const toAdd = [];
    const seen = new Set(items.map((it) => it.id));
    for (const raw of list) {
      const id = gridItemId(raw);
      if (seen.has(id)) continue;
      seen.add(id);
      toAdd.push(raw);
    }
    if (toAdd.length === 0) {
      return { ok: true, addedIds: [] };
    }
    if (items.length + toAdd.length > maxCap) {
      return { ok: false, addedIds: [], reason: 'FULL' };
    }
    const addedIds = [];
    for (const raw of toAdd) {
      const entry = makeEntry(raw);
      items.push(entry);
      addedIds.push(entry.id);
    }
    focusedId = addedIds[addedIds.length - 1];
    maybeFallbackLayout();
    return { ok: true, addedIds };
  }

  function remove(id) {
    const idx = items.findIndex((it) => it.id === id);
    if (idx === -1) return false;
    items.splice(idx, 1);
    if (zoomedId === id) zoomedId = null;
    if (focusedId === id) {
      focusedId = items[idx]?.id ?? items[idx - 1]?.id ?? null;
    }
    return true;
  }

  function move(id, targetSlot) {
    const fromIdx = items.findIndex((it) => it.id === id);
    const toIdx = Number(targetSlot);
    if (fromIdx === -1 || !Number.isInteger(toIdx) || toIdx < 0 || toIdx >= items.length) {
      return false;
    }
    if (fromIdx === toIdx) return true;
    const tmp = items[fromIdx];
    items[fromIdx] = items[toIdx];
    items[toIdx] = tmp;
    focusedId = id;
    return true;
  }

  function setLayout(nextLayout) {
    if (nextLayout === 'auto') {
      layout = 'auto';
      return { ok: true };
    }
    const cap = LAYOUT_CAPACITY[nextLayout];
    if (!cap) return { ok: false, reason: 'INVALID_LAYOUT' };
    if (items.length > cap) return { ok: false, reason: 'LAYOUT_TOO_SMALL' };
    layout = nextLayout;
    return { ok: true };
  }

  function zoom(id) {
    if (!items.some((it) => it.id === id)) return false;
    zoomedId = id;
    focusedId = id;
    return true;
  }

  function unzoom() {
    if (zoomedId === null) return false;
    zoomedId = null;
    return true;
  }

  function focus(id) {
    if (!items.some((it) => it.id === id)) return false;
    focusedId = id;
    return true;
  }

  function escape() {
    if (zoomedId !== null) {
      zoomedId = null;
      return 'unzoomed';
    }
    return 'exit';
  }

  function view() {
    return {
      layout,
      effective: effectiveLayout(),
      slots: items.map((it, slot) => ({ slot, item: { ...it } })),
      disabledLayouts: disabledLayouts(),
      zoomedId,
      focusedId,
      count: items.length,
    };
  }

  return { add, addMany, remove, move, setLayout, zoom, unzoom, focus, escape, view };
}
