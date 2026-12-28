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
  const op = entry.op === undefined ? 'add' : entry.op;
  const checked = entry.checked === undefined ? true : entry.checked;
  if (typeof checked !== 'boolean') return null;

  if (op === 'drop') {
    const { path: dropPath, expectedOid, size, kind } = entry;
    if (!isCanonicalPosixRelativePath(dropPath)) return null;
    if (typeof expectedOid !== 'string' || !OID_RE.test(expectedOid)) return null;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
    if (typeof kind !== 'string' || !VALID_KINDS.has(kind)) return null;
    return {
      op: 'drop',
      path: dropPath,
      expectedOid,
      size,
      kind,
      checked,
      invalid: false,
      invalidReason: null,
    };
  }

  if (op === 'replace') {
    const {
      path: repPath,
      expectedOid,
      oldSize,
      headSha,
      sourceSha,
      sourcePath,
      oid,
      size,
      kind,
    } = entry;
    if (!isCanonicalPosixRelativePath(repPath)) return null;
    if (typeof expectedOid !== 'string' || !OID_RE.test(expectedOid)) return null;
    if (typeof oldSize !== 'number' || !Number.isSafeInteger(oldSize) || oldSize < 0) return null;
    if (typeof headSha !== 'string' || !SHA_RE.test(headSha)) return null;
    if (typeof sourceSha !== 'string' || !SHA_RE.test(sourceSha)) return null;
    if (!isCanonicalPosixRelativePath(sourcePath)) return null;
    if (typeof oid !== 'string' || !OID_RE.test(oid)) return null;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
    if (typeof kind !== 'string' || !VALID_KINDS.has(kind)) return null;
    return {
      op: 'replace',
      path: repPath,
      expectedOid,
      oldSize,
      headSha,
      sourceSha,
      sourcePath,
      oid,
      size,
      kind,
      checked,
      invalid: false,
      invalidReason: null,
      localAvailable: null,
    };
  }

  if (op !== 'add') return null;
  const { sourceSha, sourcePath, oid, size, kind } = entry;
  if (typeof sourceSha !== 'string' || !SHA_RE.test(sourceSha)) return null;
  if (!isCanonicalPosixRelativePath(sourcePath)) return null;
  if (typeof oid !== 'string' || !OID_RE.test(oid)) return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
  if (typeof kind !== 'string' || !VALID_KINDS.has(kind)) return null;
  return {
    op: 'add',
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
 * Pure ES module for cart state management (R2 + v0.5.9 checked state + v0.5.21 persistence + v0.5.23 drops).
 * Add key: `add\0${sourceSha}\0${sourcePath}\0${oid}`
 * Drop key: `drop\0${path}\0${expectedOid}`
 */
export function createCartState({ storage, storageKey } = {}) {
  const addsByKey = new Map();
  const dropsByKey = new Map();
  const replacesByKey = new Map();
  let activeKey = typeof storageKey === 'string' && storageKey ? storageKey : null;
  let persistEnabled = Boolean(storage && activeKey);

  const itemKey = (item) => `add\0${item.sourceSha}\0${item.sourcePath}\0${item.oid}`;
  const dropKey = (entry) => `drop\0${entry.path}\0${entry.expectedOid}`;
  const replaceKey = (p) => `replace\0${p}`;

  function persist() {
    if (!persistEnabled || !storage || !activeKey || typeof storage.setItem !== 'function') {
      return;
    }
    const addPayload = [...addsByKey.values()].map((i) => ({
      op: 'add',
      sourceSha: i.sourceSha,
      sourcePath: i.sourcePath,
      oid: i.oid,
      size: i.size,
      kind: i.kind,
      checked: Boolean(i.checked),
    }));
    const dropPayload = [...dropsByKey.values()].map((d) => ({
      op: 'drop',
      path: d.path,
      expectedOid: d.expectedOid,
      size: d.size,
      kind: d.kind,
      checked: Boolean(d.checked),
    }));
    const replacePayload = [...replacesByKey.values()].map((r) => ({
      op: 'replace',
      path: r.path,
      expectedOid: r.expectedOid,
      oldSize: r.oldSize,
      headSha: r.headSha,
      sourceSha: r.sourceSha,
      sourcePath: r.sourcePath,
      oid: r.oid,
      size: r.size,
      kind: r.kind,
      checked: Boolean(r.checked),
    }));
    try {
      storage.setItem(activeKey, JSON.stringify([...addPayload, ...dropPayload, ...replacePayload]));
    } catch {
      // Degrade gracefully to memory-only mode on quota / disabled storage.
    }
  }

  return {
    hydrate(key) {
      activeKey = typeof key === 'string' && key ? key : null;
      persistEnabled = Boolean(storage && activeKey);
      addsByKey.clear();
      dropsByKey.clear();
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
        if (entry.op === 'drop') {
          dropsByKey.set(dropKey(entry), entry);
        } else if (entry.op === 'replace') {
          replacesByKey.set(replaceKey(entry.path), entry);
        } else {
          addsByKey.set(itemKey(entry), entry);
        }
      }
      return addsByKey.size + dropsByKey.size + replacesByKey.size;
    },
    add(item) {
      const k = itemKey(item);
      if (addsByKey.has(k)) return false;
      addsByKey.set(k, {
        op: 'add',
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
      const removed = addsByKey.delete(itemKey(item));
      if (removed) persist();
      return removed;
    },
    removeMany(items) {
      let removed = 0;
      for (const item of items) {
        if (addsByKey.delete(itemKey(item))) removed += 1;
      }
      if (removed > 0) persist();
      return removed;
    },
    setChecked(item, checked) {
      const entry = addsByKey.get(itemKey(item));
      if (!entry) return false;
      entry.checked = Boolean(checked);
      persist();
      return true;
    },
    toggle(item) {
      const entry = addsByKey.get(itemKey(item));
      if (!entry) return false;
      entry.checked = !entry.checked;
      persist();
      return entry.checked;
    },
    addDrop(entry) {
      const k = dropKey(entry);
      if (dropsByKey.has(k)) return false;
      dropsByKey.set(k, {
        op: 'drop',
        path: entry.path,
        expectedOid: entry.expectedOid,
        size: entry.size,
        kind: entry.kind,
        checked: entry.checked !== false,
        invalid: false,
        invalidReason: null,
      });
      persist();
      return true;
    },
    removeDrop(entry) {
      const removed = dropsByKey.delete(dropKey(entry));
      if (removed) persist();
      return removed;
    },
    hasDrop(dropPath, expectedOid) {
      return dropsByKey.has(`drop\0${dropPath}\0${expectedOid}`);
    },
    setDropChecked(entry, checked) {
      const d = dropsByKey.get(dropKey(entry));
      if (!d) return false;
      d.checked = Boolean(checked);
      persist();
      return true;
    },
    clearInvalidDrops() {
      let removed = 0;
      for (const [k, d] of dropsByKey.entries()) {
        if (d.invalid) {
          dropsByKey.delete(k);
          removed += 1;
        }
      }
      if (removed > 0) persist();
      return removed;
    },
    reconcileDropsWithHead(_headSha, headAssets) {
      const byPath = new Map();
      if (Array.isArray(headAssets)) {
        for (const a of headAssets) {
          if (a && typeof a.path === 'string' && typeof a.oid === 'string') {
            byPath.set(a.path, a.oid);
          }
        }
      }
      let total = 0;
      let valid = 0;
      let invalid = 0;
      for (const d of dropsByKey.values()) {
        total += 1;
        const oid = byPath.get(d.path);
        if (oid === undefined) {
          d.invalid = true;
          d.invalidReason = 'PATH_MISSING';
          invalid += 1;
        } else if (oid !== d.expectedOid) {
          d.invalid = true;
          d.invalidReason = 'OID_MISMATCH';
          invalid += 1;
        } else {
          d.invalid = false;
          d.invalidReason = null;
          valid += 1;
        }
      }
      for (const r of replacesByKey.values()) {
        total += 1;
        const oid = byPath.get(r.path);
        if (oid === undefined) {
          r.invalid = true;
          r.invalidReason = 'PATH_MISSING';
          invalid += 1;
        } else if (oid !== r.expectedOid) {
          r.invalid = true;
          r.invalidReason = 'OID_MISMATCH';
          invalid += 1;
        } else {
          r.invalid = false;
          r.invalidReason = null;
          valid += 1;
        }
      }
      return { total, valid, invalid };
    },
    addReplace(entry) {
      const conflicts = [];
      const rk = replaceKey(entry.path);
      if (replacesByKey.has(rk)) conflicts.push('replace');
      for (const d of dropsByKey.values()) {
        if (d.path === entry.path) conflicts.push('drop');
      }
      for (const a of addsByKey.values()) {
        if (a.sourcePath === entry.path) conflicts.push('add');
      }
      if (conflicts.length > 0) {
        return { ok: false, conflict: conflicts };
      }
      replacesByKey.set(rk, {
        op: 'replace',
        path: entry.path,
        expectedOid: entry.expectedOid,
        oldSize: entry.oldSize ?? 0,
        headSha: entry.headSha,
        sourceSha: entry.sourceSha,
        sourcePath: entry.sourcePath ?? entry.path,
        oid: entry.oid,
        size: entry.size,
        kind: entry.kind,
        checked: entry.checked !== false,
        invalid: false,
        invalidReason: null,
        localAvailable: entry.localAvailable ?? null,
      });
      persist();
      return { ok: true, conflict: [] };
    },
    removeReplace(repPath) {
      const removed = replacesByKey.delete(replaceKey(repPath));
      if (removed) persist();
      return removed;
    },
    resolveConflict(repPath, choice, entry) {
      if (choice === 'keep') return false;
      replacesByKey.delete(replaceKey(repPath));
      for (const [k, d] of dropsByKey.entries()) {
        if (d.path === repPath) dropsByKey.delete(k);
      }
      for (const [k, a] of addsByKey.entries()) {
        if (a.sourcePath === repPath) addsByKey.delete(k);
      }
      if (entry) {
        replacesByKey.set(replaceKey(entry.path), {
          op: 'replace',
          path: entry.path,
          expectedOid: entry.expectedOid,
          oldSize: entry.oldSize ?? 0,
          headSha: entry.headSha,
          sourceSha: entry.sourceSha,
          sourcePath: entry.sourcePath ?? entry.path,
          oid: entry.oid,
          size: entry.size,
          kind: entry.kind,
          checked: entry.checked !== false,
          invalid: false,
          invalidReason: null,
          localAvailable: entry.localAvailable ?? null,
        });
      }
      persist();
      return true;
    },
    setReplaceChecked(repPath, checked) {
      const r = replacesByKey.get(replaceKey(repPath));
      if (!r) return false;
      r.checked = Boolean(checked);
      persist();
      return true;
    },
    replaces() {
      return [...replacesByKey.values()];
    },
    checkedReplaces() {
      return [...replacesByKey.values()].filter((r) => r.checked && !r.invalid);
    },
    checkedReplaceCount() {
      let n = 0;
      for (const r of replacesByKey.values()) {
        if (r.checked && !r.invalid) n += 1;
      }
      return n;
    },
    planItems() {
      const out = [];
      for (const i of addsByKey.values()) {
        if (i.checked) {
          out.push({ sourceSha: i.sourceSha, sourcePath: i.sourcePath, oid: i.oid });
        }
      }
      for (const r of replacesByKey.values()) {
        if (r.checked && !r.invalid) {
          out.push({ sourceSha: r.sourceSha, sourcePath: r.sourcePath, oid: r.oid });
        }
      }
      return out;
    },
    planDrops() {
      const out = [];
      for (const d of dropsByKey.values()) {
        if (d.checked && !d.invalid) {
          out.push({ path: d.path, expectedOid: d.expectedOid });
        }
      }
      for (const r of replacesByKey.values()) {
        if (r.checked && !r.invalid) {
          out.push({ path: r.path, expectedOid: r.expectedOid });
        }
      }
      return out;
    },
    mergeConfirmedReplaces(plan) {
      if (!plan || !Array.isArray(plan.drops) || !Array.isArray(plan.items)) return 0;
      let merged = 0;
      for (const d of plan.drops) {
        if (!d || !d.replacedBy) continue;
        const rb = d.replacedBy;
        const ak = itemKey({ sourceSha: rb.sourceSha, sourcePath: rb.sourcePath, oid: rb.oid });
        const dk = dropKey({ path: d.path, expectedOid: d.expectedOid });
        const addEntry = addsByKey.get(ak);
        const dropEntry = dropsByKey.get(dk);
        if (!addEntry || !dropEntry) continue;
        addsByKey.delete(ak);
        dropsByKey.delete(dk);
        replacesByKey.set(replaceKey(d.path), {
          op: 'replace',
          path: d.path,
          expectedOid: d.expectedOid,
          oldSize: dropEntry.size ?? 0,
          headSha: plan.headSha,
          sourceSha: addEntry.sourceSha,
          sourcePath: addEntry.sourcePath,
          oid: addEntry.oid,
          size: addEntry.size,
          kind: addEntry.kind,
          checked: Boolean(addEntry.checked && dropEntry.checked),
          invalid: false,
          invalidReason: null,
          localAvailable: addEntry.localAvailable ?? null,
        });
        merged += 1;
      }
      if (merged > 0) persist();
      return merged;
    },
    drops() {
      return [...dropsByKey.values()];
    },
    checkedDrops() {
      return [...dropsByKey.values()].filter((d) => d.checked && !d.invalid);
    },
    checkedDropCount() {
      let n = 0;
      for (const d of dropsByKey.values()) {
        if (d.checked && !d.invalid) n += 1;
      }
      return n;
    },
    clear() {
      addsByKey.clear();
      dropsByKey.clear();
      replacesByKey.clear();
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
      for (const entry of addsByKey.values()) {
        if (entry.sourceSha !== sourceSha) continue;
        entry.localAvailable = availSet.has(`${entry.sourcePath}\0${entry.oid}`);
        updated += 1;
      }
      for (const r of replacesByKey.values()) {
        if (r.sourceSha !== sourceSha) continue;
        r.localAvailable = availSet.has(`${r.sourcePath}\0${r.oid}`);
        updated += 1;
      }
      return updated;
    },
    pendingSourceShas() {
      const shas = new Set();
      for (const entry of [...addsByKey.values(), ...replacesByKey.values()]) {
        if (entry.localAvailable === null) shas.add(entry.sourceSha);
      }
      return [...shas];
    },
    pendingCount() {
      let n = 0;
      for (const entry of [...addsByKey.values(), ...replacesByKey.values()]) {
        if (entry.localAvailable === null) n += 1;
      }
      return n;
    },
    items() {
      return [...addsByKey.values()];
    },
    checkedItems() {
      return [...addsByKey.values()].filter((i) => i.checked);
    },
    checkedCount() {
      let n = 0;
      for (const i of addsByKey.values()) {
        if (i.checked) n += 1;
      }
      return n;
    },
    count() {
      return addsByKey.size;
    },
    totalCount() {
      return addsByKey.size + dropsByKey.size + replacesByKey.size;
    },
  };
}
