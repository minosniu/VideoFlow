const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const OID_RE = /^[0-9a-f]{64}$/;
const VALID_KINDS = new Set(['image', 'video', 'audio', 'other']);

function isCanonicalPosixRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0) return false;
  if (p.includes('\0') || p.includes('\\')) return false;
  if (p.startsWith('/') || p.endsWith('/')) return false;
  const parts = p.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return false;
  }
  return true;
}

function validatePersistedEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const { sourceSha, sourcePath, oid, size, kind, checked } = entry;
  if (typeof sourceSha !== 'string' || !SHA_RE.test(sourceSha)) return null;
  if (!isCanonicalPosixRelativePath(sourcePath)) return null;
  if (typeof oid !== 'string' || !OID_RE.test(oid)) return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
  if (typeof kind !== 'string' || !VALID_KINDS.has(kind)) return null;
  if (typeof checked !== 'boolean') return null;
  return {
    sourceSha,
    sourcePath,
    oid,
    size,
    kind,
    localAvailable: null,
    checked,
  };
}

/**
 * Pure ES module for cart state management (R2 + v0.5.9 checked state + v0.5.21 persistence).
 * Keyed in memory by `${sourceSha}\0${sourcePath}\0${oid}`.
 */
export function createCartState({ storage, storageKey } = {}) {
  const byKey = new Map();
  let activeKey = typeof storageKey === 'string' && storageKey ? storageKey : null;
  let persistEnabled = Boolean(storage && activeKey);

  const itemKey = (item) => `${item.sourceSha}\0${item.sourcePath}\0${item.oid}`;

  function persist() {
    if (!persistEnabled || !storage || !activeKey || typeof storage.setItem !== 'function') {
      return;
    }
    const payload = [...byKey.values()].map((i) => ({
      sourceSha: i.sourceSha,
      sourcePath: i.sourcePath,
      oid: i.oid,
      size: i.size,
      kind: i.kind,
      checked: Boolean(i.checked),
    }));
    try {
      storage.setItem(activeKey, JSON.stringify(payload));
    } catch {
      // Degrade gracefully to memory-only mode on quota / disabled storage.
    }
  }

  return {
    hydrate(key) {
      activeKey = typeof key === 'string' && key ? key : null;
      persistEnabled = Boolean(storage && activeKey);
      byKey.clear();
      if (!storage || !activeKey || typeof storage.getItem !== 'function') {
        return 0;
      }
      let raw;
      try {
        raw = storage.getItem(activeKey);
      } catch {
        return 0;
      }
      if (raw == null || raw === '') return 0;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return 0;
      }
      if (!Array.isArray(parsed)) return 0;
      const validated = [];
      for (const entry of parsed) {
        const v = validatePersistedEntry(entry);
        if (!v) {
          // If one entry is invalid, drop the whole payload.
          return 0;
        }
        validated.push(v);
      }
      for (const entry of validated) {
        byKey.set(itemKey(entry), entry);
      }
      return byKey.size;
    },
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
      persist();
      return true;
    },
    remove(item) {
      const removed = byKey.delete(itemKey(item));
      if (removed) persist();
      return removed;
    },
    removeMany(items) {
      let removed = 0;
      for (const item of items) {
        if (byKey.delete(itemKey(item))) removed += 1;
      }
      if (removed > 0) persist();
      return removed;
    },
    setChecked(item, checked) {
      const entry = byKey.get(itemKey(item));
      if (!entry) return false;
      entry.checked = Boolean(checked);
      persist();
      return true;
    },
    toggle(item) {
      const entry = byKey.get(itemKey(item));
      if (!entry) return false;
      entry.checked = !entry.checked;
      persist();
      return entry.checked;
    },
    clear() {
      byKey.clear();
      persist();
    },
    applyAvailability(sourceSha, assets) {
      const availSet = new Set();
      if (Array.isArray(assets)) {
        for (const a of assets) {
          if (a && a.localAvailable && typeof a.path === 'string' && typeof a.oid === 'string') {
            availSet.add(`${a.path}\0${a.oid}`);
          }
        }
      }
      let updated = 0;
      for (const entry of byKey.values()) {
        if (entry.sourceSha !== sourceSha) continue;
        entry.localAvailable = availSet.has(`${entry.sourcePath}\0${entry.oid}`);
        updated += 1;
      }
      return updated;
    },
    pendingCount() {
      let n = 0;
      for (const i of byKey.values()) {
        if (i.localAvailable === null) n += 1;
      }
      return n;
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
