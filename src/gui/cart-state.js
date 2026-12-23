/**
 * Pure ES module for cart state management (R2).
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
      });
      return true;
    },
    remove(item) {
      return byKey.delete(itemKey(item));
    },
    clear() {
      byKey.clear();
    },
    items() {
      return [...byKey.values()];
    },
    count() {
      return byKey.size;
    },
  };
}
