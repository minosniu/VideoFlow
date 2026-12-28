import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const { createCartState } = await import(
  pathToFileURL(path.join(ROOT, 'src', 'features', 'cart', 'gui', 'index.js')).href
);
const { assetRowActions, cartButtonState, filterAssets } = await import(
  pathToFileURL(path.join(ROOT, 'src', 'gui', 'readonly-view.js')).href
);

function makeFakeStorage() {
  const map = new Map();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k) : null),
    setItem: (k: string, v: string) => map.set(k, v),
    removeItem: (k: string) => map.delete(k),
  };
}

const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);
const OID1 = 'a'.repeat(64);
const OID2 = 'b'.repeat(64);

describe('v0.5.24 Phase 2: GUI pure state tests (U1, U2, U5, U8)', () => {
  it('U1: assetRowActions matrix respects localAvailable, same, modified, only_in_target, and HEAD', () => {
    assert.deepEqual(
      assetRowActions({ isHead: true, diffStatus: 'same', localAvailable: true, readOnly: false }),
      { canDrop: true, canAdd: false, canReplace: false, canCopy: false, label: null },
    );
    assert.equal(
      assetRowActions({ isHead: false, diffStatus: 'modified', localAvailable: false }).label,
      'missingLocal',
    );
    assert.equal(
      assetRowActions({ isHead: false, diffStatus: 'same', baseOid: OID1, oid: OID1, localAvailable: true }).label,
      'inUse',
    );
    assert.deepEqual(
      assetRowActions({ isHead: false, diffStatus: 'modified', localAvailable: true, readOnly: false }),
      { canDrop: false, canAdd: false, canReplace: true, canCopy: true, label: null },
    );
    assert.deepEqual(
      assetRowActions({ isHead: false, diffStatus: 'only_in_target', localAvailable: true, readOnly: false }),
      { canDrop: false, canAdd: true, canReplace: false, canCopy: false, label: null },
    );
  });

  it('U2: cart replace entry is atomic, persists, expands to planItems/planDrops, and disables Apply', () => {
    const storage = makeFakeStorage();
    const cart = createCartState({ storage, storageKey: 'k1' });
    const res = cart.addReplace({
      path: 'clips/a.mp4',
      expectedOid: OID2,
      oldSize: 200,
      headSha: SHA2,
      sourceSha: SHA1,
      sourcePath: 'clips/a.mp4',
      oid: OID1,
      size: 100,
      kind: 'video',
    });
    assert.equal(res.ok, true);
    assert.equal(cart.checkedReplaceCount(), 1);
    assert.equal(cart.planItems().length, 1);
    assert.equal(cart.planDrops().length, 1);

    // Duplicate replace returns conflict
    const dup = cart.addReplace({
      path: 'clips/a.mp4',
      expectedOid: OID2,
      oldSize: 200,
      headSha: SHA2,
      sourceSha: SHA1,
      sourcePath: 'clips/a.mp4',
      oid: OID1,
      size: 100,
      kind: 'video',
    });
    assert.equal(dup.ok, false);
    assert.deepEqual(dup.conflict, ['replace']);

    // cartButtonState disables Apply with HAS_REPLACE_OR_DROP
    const btn = cartButtonState({ checkedCount: 0, checkedDropCount: 0, checkedReplaceCount: 1 });
    assert.equal(btn.applyDisabled, true);
    assert.equal(btn.applyDisabledReason, 'HAS_REPLACE_OR_DROP');
    assert.equal(btn.saveDisabled, false);

    // Hydrate restores replace entry
    const cart2 = createCartState({ storage, storageKey: 'k1' });
    assert.equal(cart2.hydrate('k1'), 1);
    assert.equal(cart2.checkedReplaceCount(), 1);
  });

  it('U5: filterAssets filters by query, kind, diff, and collapsed directories', () => {
    const assets = [
      { path: 'clips/a.mp4', kind: 'video', diffStatus: 'modified' },
      { path: 'clips/b.png', kind: 'image', diffStatus: 'same' },
      { path: 'audio/c.wav', kind: 'audio', diffStatus: 'only_in_target' },
    ];
    assert.equal(filterAssets(assets, { query: 'a.mp4' }).hits, 1);
    assert.equal(filterAssets(assets, { kind: 'image' }).hits, 1);
    assert.equal(filterAssets(assets, { diff: 'only_in_target' }).hits, 1);
    const folded = filterAssets(assets, { collapsed: new Set(['clips']) });
    assert.equal(folded.hits, 1);
    assert.equal(folded.rows[0].path, 'audio/c.wav');
  });

  it('U8: mergeConfirmedReplaces merges legacy add+drop only on exact replacedBy match', () => {
    const cart = createCartState();
    cart.add({ sourceSha: SHA1, sourcePath: 'clips/a.mp4', oid: OID1, size: 100, kind: 'video' });
    cart.addDrop({ path: 'clips/a.mp4', expectedOid: OID2, size: 200, kind: 'video' });
    const merged = cart.mergeConfirmedReplaces({
      headSha: SHA2,
      items: [{ sourceSha: SHA1, sourcePath: 'clips/a.mp4', oid: OID1, target: 'clips/a.mp4', action: 'replace' }],
      drops: [{ path: 'clips/a.mp4', expectedOid: OID2, replacedBy: { sourceSha: SHA1, sourcePath: 'clips/a.mp4', oid: OID1 } }],
    });
    assert.equal(merged, 1);
    assert.equal(cart.count(), 0);
    assert.equal(cart.drops().length, 0);
    assert.equal(cart.checkedReplaceCount(), 1);
  });
});
