/**
 * Pure ES module for cart state management (R2 + v0.5.9 checked state).
 * Keyed in memory by `${sourceSha}\0${sourcePath}\0${oid}`.
 */
export function createCartState() {
  const byKey = new Map();

  const itemKey = (item) => `${item.sourceSha}\0${item.sourcePath}\0${item.oid}`;

  return {
    add(item) {
      const k = itemKey(item);
      if (byKey.has(k)) return false;
      byKey.set(k, {
        sourceSha: item.sourceSha,
        sourcePath: item.sourcePath,
        oid: item.oid,
        size: item.size,
        kind: item.kind,
        localAvailable: item.localAvailable,
        checked: item.checked !== false,
      });
      return true;
    },
    remove(item) {
      return byKey.delete(itemKey(item));
    },
    removeMany(items) {
      let removed = 0;
      for (const item of items) {
        if (byKey.delete(itemKey(item))) removed += 1;
      }
      return removed;
    },
    setChecked(item, checked) {
      const entry = byKey.get(itemKey(item));
      if (!entry) return false;
      entry.checked = Boolean(checked);
      return true;
    },
    toggle(item) {
      const entry = byKey.get(itemKey(item));
      if (!entry) return false;
      entry.checked = !entry.checked;
      return entry.checked;
    },
    clear() {
      byKey.clear();
    },
    items() {
      return [...byKey.values()];
    },
    checkedItems() {
      return [...byKey.values()].filter((i) => i.checked);
    },
    checkedCount() {
      let n = 0;
      for (const i of byKey.values()) {
        if (i.checked) n += 1;
      }
      return n;
    },
    count() {
      return byKey.size;
    },
  };
}
