import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { assetKindFromPath } from '../src/git/snapshots.js';

const loadGui = async (file: string) =>
  import(pathToFileURL(path.resolve('src/gui', file)).href);
const loadCart = async () =>
  import(pathToFileURL(path.resolve('src/features/cart/gui/index.js')).href);
const loadGraph = async () =>
  import(pathToFileURL(path.resolve('src/features/graph/gui/index.js')).href);

describe('P1: pure UI state modules and asset kind', () => {
  it('assetKindFromPath maps image/video/audio/other', () => {
    assert.equal(assetKindFromPath('frames/a.png'), 'image');
    assert.equal(assetKindFromPath('frames/a.JPG'), 'image');
    assert.equal(assetKindFromPath('clips/b.mp4'), 'video');
    assert.equal(assetKindFromPath('audio/c.wav'), 'audio');
    assert.equal(assetKindFromPath('data/d.bin'), 'other');
  });

  it('layoutGraph handles merge (2 edges), octopus (3 edges), and missing parent stub', async () => {
    const { layoutGraph } = await loadGraph();
    const result = layoutGraph(
      [
        { sha: 'oct', parents: ['p1', 'p2', 'p3'] },
        { sha: 'p1', parents: ['base'] },
        { sha: 'p2', parents: ['base'] },
        { sha: 'p3', parents: ['missing'] },
        { sha: 'base', parents: [] },
      ],
      { headSha: 'oct' },
    );
    assert.equal(result.rows.length, 5);
    assert.equal(result.mainlineConfirmed, true);
    assert.equal(result.headIndex, 0);
    const octOut = result.segments.filter((s: { fromRow: number }) => s.fromRow === 0);
    assert.equal(octOut.length, 3);
    assert.deepEqual(
      octOut.map((s: { parentIndex: number }) => s.parentIndex).sort(),
      [1, 2, 3],
    );
    const p3Idx = result.rows.findIndex((r: { sha: string }) => r.sha === 'p3');
    const p3Stubs = result.segments.filter(
      (s: { fromRow: number; kind: string }) => s.fromRow === p3Idx && s.kind === 'dangling',
    );
    assert.equal(p3Stubs.length, 1);
  });

  it('cart-state tracks checked state, toggle, checkedItems, and removeMany', async () => {
    const { createCartState } = await loadCart();
    const cart = createCartState();
    const a = { sourceSha: 's1', sourcePath: 'a.mp4', oid: 'o1' };
    const b = { sourceSha: 's2', sourcePath: 'b.png', oid: 'o2' };
    assert.equal(cart.add(a), true);
    assert.equal(cart.add(a), false);
    assert.equal(cart.add(b), true);
    assert.equal(cart.count(), 2);
    assert.equal(cart.checkedCount(), 2);

    assert.equal(cart.toggle(a), false);
    assert.equal(cart.checkedCount(), 1);
    assert.equal(cart.checkedItems()[0].sourcePath, 'b.png');

    assert.equal(cart.setChecked(a, true), true);
    assert.equal(cart.checkedCount(), 2);
    assert.equal(cart.removeMany([a]), 1);
    assert.equal(cart.count(), 1);
    assert.equal(cart.items()[0].sourcePath, 'b.png');
  });

  it('preview-state discards stale tokens and aborts on replace/close', async () => {
    const { createPreviewState } = await loadGui('preview-state.js');
    const preview = createPreviewState();
    const r1 = preview.open('k1');
    assert.equal(preview.isCurrent(r1.token), true);
    assert.equal(r1.signal?.aborted, false);

    const r2 = preview.open('k2');
    assert.equal(r1.signal?.aborted, true);
    assert.equal(preview.isCurrent(r1.token), false);
    assert.equal(preview.isCurrent(r2.token), true);

    preview.close();
    assert.equal(r2.signal?.aborted, true);
    assert.equal(preview.isCurrent(r2.token), false);
    assert.equal(preview.currentKey(), null);
  });

  it('checkout-state double-click detector and pickBranchRef', async () => {
    const { createDoubleClickDetector, pickBranchRef } = await loadGui('checkout-state.js');
    let now = 1000;
    const det = createDoubleClickDetector({ windowMs: 400, now: () => now });

    assert.equal(det.hit('a'), false);
    now = 1400; // exactly 400ms
    assert.equal(det.hit('a'), true);
    now = 1500; // third click after hit must not re-fire
    assert.equal(det.hit('a'), false);
    now = 1901; // 401ms gap
    assert.equal(det.hit('a'), false);
    now = 2000; // different key
    assert.equal(det.hit('b'), false);
    now = 2100;
    assert.equal(det.hit('b'), true);

    assert.equal(pickBranchRef(['HEAD -> main', 'tag: v1']), 'main');
    assert.equal(pickBranchRef(['tag: v1', 'HEAD']), null);
    assert.equal(pickBranchRef(['origin/main']), 'origin/main');
    assert.equal(pickBranchRef([]), null);

    const html = fs.readFileSync(path.resolve('src/gui/index.html'), 'utf8');
    assert.equal(/<button[^>]*id="[^"]*checkout[^"]*"/i.test(html), false);
  });

  it('v0.5.17 G1-G9: graph click controller, tag checkout resolution, and resolveGraphView', async () => {
    const {
      createGraphClickController,
      tagClickKey,
      resolveTagCheckout,
    } = await loadGui('checkout-state.js');
    const { resolveGraphView } = await loadGraph();

    let now = 1000;
    const ctrl = createGraphClickController({ windowMs: 400, now: () => now });

    // G1: rowHit then tagHit on same SHA inside window -> neither fires
    assert.equal(ctrl.rowHit('sha1'), false);
    now = 1100;
    assert.equal(ctrl.tagHit(tagClickKey('sha1', 'v1', 'oid1')), false);

    // G2: tagHit x2 with same key -> true exactly once
    now = 1200;
    assert.equal(ctrl.tagHit(tagClickKey('sha1', 'v1', 'oid1')), true);
    now = 1250;
    assert.equal(ctrl.tagHit(tagClickKey('sha1', 'v1', 'oid1')), false);

    // G3: different tagOid with same tag -> no double-click
    now = 2000;
    assert.equal(ctrl.tagHit(tagClickKey('sha1', 'v1', 'oidA')), false);
    now = 2100;
    assert.equal(ctrl.tagHit(tagClickKey('sha1', 'v1', 'oidB')), false);

    // G4: reset() clears both detectors
    now = 3000;
    assert.equal(ctrl.rowHit('sha1'), false);
    assert.equal(ctrl.tagHit(tagClickKey('sha1', 'v1', 'oid1')), false);
    ctrl.reset();
    now = 3100;
    assert.equal(ctrl.rowHit('sha1'), false);
    assert.equal(ctrl.tagHit(tagClickKey('sha1', 'v1', 'oid1')), false);

    // G5: resolveTagCheckout without tagOid -> TAG_OID_MISSING
    assert.deepEqual(resolveTagCheckout({ sha: 's1', tag: 'v1', tagOid: '' }), {
      ok: false,
      reason: 'TAG_OID_MISSING',
    });
    assert.deepEqual(resolveTagCheckout({ sha: 's1', tag: 'v1', tagOid: 'oid1' }), {
      ok: true,
      payload: { sha: 's1', ref: 'v1', expectedTagOid: 'oid1' },
    });

    // G6: hidden selected SHA in Releases Only
    const g6 = resolveGraphView({
      filter: 'releases',
      releaseStatus: 'loaded',
      releaseCount: 1,
      visibleShas: new Set(['s1']),
      selectedSha: 's2',
    });
    assert.equal(g6.selectionHidden, true);
    assert.equal(g6.effectiveFilter, 'releases');

    // G7: releaseStatus error + filter releases -> fallback to all, retry shown, tags disabled
    const g7 = resolveGraphView({
      filter: 'releases',
      releaseStatus: 'error',
      releaseCount: 0,
      visibleShas: new Set(),
      selectedSha: 's1',
    });
    assert.equal(g7.effectiveFilter, 'all');
    assert.equal(g7.showRetry, true);
    assert.equal(g7.tagsEnabled, false);

    // G8: loading -> tags disabled
    const g8 = resolveGraphView({
      filter: 'releases',
      releaseStatus: 'loading',
      releaseCount: 0,
      visibleShas: new Set(),
      selectedSha: 's1',
    });
    assert.equal(g8.tagsEnabled, false);

    // G9: loaded with 0 releases -> showEmptyReleases true
    const g9 = resolveGraphView({
      filter: 'releases',
      releaseStatus: 'loaded',
      releaseCount: 0,
      visibleShas: new Set(),
      selectedSha: 's1',
    });
    assert.equal(g9.showEmptyReleases, true);
  });

  it('v0.5.19: graph-state.js pure helpers handle cold-start and release button states', async () => {
    const {
      shouldShowMainlineHint,
      shouldAutoSelectHead,
      releaseButtonState,
      headStatusText,
    } = await loadGraph();

    assert.equal(shouldShowMainlineHint({ commitCount: 0, effectiveFilter: 'all', mainlineConfirmed: false }), false);
    assert.equal(shouldShowMainlineHint({ commitCount: 2, effectiveFilter: 'all', mainlineConfirmed: false }), true);
    assert.equal(shouldShowMainlineHint({ commitCount: 2, effectiveFilter: 'releases', mainlineConfirmed: false }), false);
    assert.equal(shouldShowMainlineHint({ commitCount: 2, effectiveFilter: 'all', mainlineConfirmed: true }), false);

    assert.equal(shouldAutoSelectHead({ snapshotsLength: 0, selectedSha: '', headSha: 'abc' }), false);
    assert.equal(shouldAutoSelectHead({ snapshotsLength: 1, selectedSha: 'sel', headSha: 'abc' }), false);
    assert.equal(shouldAutoSelectHead({ snapshotsLength: 1, selectedSha: '', headSha: null }), false);
    assert.equal(shouldAutoSelectHead({ snapshotsLength: 1, selectedSha: '', headSha: 'abc' }), true);

    assert.deepEqual(releaseButtonState({ selectedSha: '', readOnly: false }), {
      disabled: true,
      labelKey: 'release.button',
    });
    assert.deepEqual(releaseButtonState({ selectedSha: '', readOnly: true }), {
      disabled: true,
      labelKey: 'release.previewButton',
    });
    assert.deepEqual(releaseButtonState({ selectedSha: 'abc', readOnly: false }), {
      disabled: false,
      labelKey: 'release.button',
    });
    assert.deepEqual(releaseButtonState({ selectedSha: 'abc', readOnly: true }), {
      disabled: false,
      labelKey: 'release.previewButton',
    });

    assert.equal(headStatusText({ shortSha: 'abc1234', branch: 'main', unbornLabel: '未提交' }), 'main@abc1234');
    assert.equal(headStatusText({ shortSha: 'abc1234', branch: null, unbornLabel: '未提交' }), 'DETACHED@abc1234');
    assert.equal(headStatusText({ shortSha: '', branch: 'main', unbornLabel: '未提交' }), 'main (未提交)');
    assert.equal(headStatusText({ shortSha: '', branch: null, unbornLabel: '未提交' }), '');
  });

  it('v0.5.21 S3: cart-state persistence, validation, and applyAvailability', async () => {
    const { createCartState } = await loadCart();
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    const sha1 = 'a'.repeat(40);
    const sha2 = 'b'.repeat(40);
    const oid1 = '1'.repeat(64);
    const oid2 = '2'.repeat(64);

    const cart = createCartState({ storage });
    cart.hydrate('vf_cart_v1:ws1');
    assert.equal(cart.count(), 0);
    cart.add({ sourceSha: sha1, sourcePath: 'clips/a.mp4', oid: oid1, size: 100, kind: 'video', localAvailable: true });
    cart.add({ sourceSha: sha2, sourcePath: 'clips/b.mp4', oid: oid2, size: 200, kind: 'video', localAvailable: true });
    cart.setChecked({ sourceSha: sha2, sourcePath: 'clips/b.mp4', oid: oid2 }, false);

    // Persisted payload must NOT contain localAvailable
    const saved = JSON.parse(store.get('vf_cart_v1:ws1') || '[]');
    assert.equal(saved.length, 2);
    assert.equal('localAvailable' in saved[0], false);

    // New instance hydrates with localAvailable: null (pending)
    const cart2 = createCartState({ storage });
    cart2.hydrate('vf_cart_v1:ws1');
    assert.equal(cart2.count(), 2);
    assert.equal(cart2.pendingCount(), 2);
    assert.equal(cart2.items()[0].localAvailable, null);
    assert.equal(cart2.items()[1].checked, false);

    cart2.applyAvailability(sha1, [{ path: 'clips/a.mp4', oid: oid1, localAvailable: true }]);
    assert.equal(cart2.pendingCount(), 1);
    assert.equal(cart2.items()[0].localAvailable, true);
    cart2.applyAvailability(sha2, []);
    assert.equal(cart2.pendingCount(), 0);
    assert.equal(cart2.items()[1].localAvailable, false);

    // One corrupt entry drops the whole payload
    store.set('vf_cart_v1:ws2', JSON.stringify([
      { sourceSha: sha1, sourcePath: 'clips/a.mp4', oid: oid1, size: 10, kind: 'video', checked: true },
      { sourceSha: sha1, sourcePath: 'clips/./bad.mp4', oid: oid1, size: 10, kind: 'video', checked: true },
    ]));
    const cart3 = createCartState({ storage });
    assert.equal(cart3.hydrate('vf_cart_v1:ws2'), 0);
    assert.equal(cart3.count(), 0);

    // Throwing storage degrades cleanly to memory-only
    const throwingStorage = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('quota'); },
    };
    const cart4 = createCartState({ storage: throwingStorage });
    assert.equal(cart4.hydrate('vf_cart_v1:ws3'), 0);
    assert.equal(cart4.add({ sourceSha: sha1, sourcePath: 'a.mp4', oid: oid1, size: 1, kind: 'video', localAvailable: true }), true);
    assert.equal(cart4.count(), 1);
  });

  it('v0.5.26 R4: pendingCount and applyAvailability cover both add and replace items', async () => {
    const { createCartState } = await loadCart();
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    const sha1 = 'a'.repeat(40);
    const sha2 = 'b'.repeat(40);
    const oid1 = '1'.repeat(64);
    const oid2 = '2'.repeat(64);
    const oidTarget = '3'.repeat(64);

    // 1 add + 1 replace sharing the same sourceSha: pending goes from 2 to 0 in one applyAvailability call
    const cart = createCartState({ storage });
    cart.hydrate('vf_cart_v1:r4-shared');
    assert.equal(cart.add({
      sourceSha: sha1,
      sourcePath: 'clips/add.mp4',
      oid: oid1,
      size: 100,
      kind: 'video',
      localAvailable: true,
    }), true);
    assert.equal(cart.addReplace({
      path: 'clips/target.mp4',
      headSha: sha2,
      sourceSha: sha1,
      sourcePath: 'clips/rep.mp4',
      oid: oid2,
      size: 200,
      kind: 'video',
      expectedOid: oidTarget,
      localAvailable: true,
    }).ok, true);

    const hydrated = createCartState({ storage });
    hydrated.hydrate('vf_cart_v1:r4-shared');
    assert.equal(hydrated.pendingCount(), 2);
    assert.deepEqual(hydrated.pendingSourceShas(), [sha1]);
    assert.equal(hydrated.items()[0].localAvailable, null);
    assert.equal(hydrated.replaces()[0].localAvailable, null);

    const updated = hydrated.applyAvailability(sha1, [
      { path: 'clips/add.mp4', oid: oid1, localAvailable: true },
      { path: 'clips/rep.mp4', oid: oid2, localAvailable: false },
    ]);
    assert.equal(updated, 2);
    assert.equal(hydrated.pendingCount(), 0);
    assert.deepEqual(hydrated.pendingSourceShas(), []);
    assert.equal(hydrated.items()[0].localAvailable, true);
    assert.equal(hydrated.replaces()[0].localAvailable, false);

    // replace-only cart: pendingCount is 1, request failure clears pending to 0 and marks unavailable
    const repOnly = createCartState({ storage });
    repOnly.hydrate('vf_cart_v1:r4-rep-only');
    assert.equal(repOnly.addReplace({
      path: 'clips/target2.mp4',
      headSha: sha1,
      sourceSha: sha2,
      sourcePath: 'clips/only.mp4',
      oid: oid2,
      size: 300,
      kind: 'video',
      expectedOid: oidTarget,
      localAvailable: true,
    }).ok, true);

    const repOnlyHydrated = createCartState({ storage });
    repOnlyHydrated.hydrate('vf_cart_v1:r4-rep-only');
    assert.equal(repOnlyHydrated.pendingCount(), 1);
    assert.equal(repOnlyHydrated.applyAvailability(sha2, []), 1);
    assert.equal(repOnlyHydrated.pendingCount(), 0);
    assert.equal(repOnlyHydrated.replaces()[0].localAvailable, false);
  });

  it('v0.5.21 S3: preview-state hover/pinned modes and pin()', async () => {
    const { createPreviewState } = await loadGui('preview-state.js');
    const preview = createPreviewState();
    assert.equal(preview.mode(), null);
    assert.equal(preview.isPinned(), false);
    assert.equal(preview.pin(), false);

    const r1 = preview.open('k1');
    assert.equal(r1.mode, 'hover');
    assert.equal(preview.mode(), 'hover');
    assert.equal(preview.isPinned(), false);
    assert.equal(preview.pin(), true);
    assert.equal(preview.isPinned(), true);

    const r2 = preview.open('k2', { mode: 'pinned' });
    assert.equal(r1.signal?.aborted, true);
    assert.equal(r2.mode, 'pinned');
    assert.equal(preview.isPinned(), true);

    preview.close();
    assert.equal(preview.mode(), null);
    assert.equal(preview.isPinned(), false);
    assert.equal(r2.signal?.aborted, true);
  });

  it('v0.5.21 S3: listBranchRefs (drops */HEAD) and formatCompactTime', async () => {
    const { listBranchRefs, formatCompactTime } = await loadGui('checkout-state.js');
    assert.deepEqual(
      listBranchRefs(['HEAD -> main', 'origin/HEAD', 'origin/main', 'main', 'tag: v1', 'refs/videoflow/x', 'feat/a']),
      ['main', 'origin/main', 'feat/a'],
    );

    const iso = '2026-05-12T08:09:00.000Z';
    const d = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, '0');
    const expected = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    assert.equal(formatCompactTime(iso), expected);
    assert.equal(formatCompactTime('not-a-date'), '');
    assert.equal(formatCompactTime(''), '');
  });

  it('v0.5.23: cart-state add/drop management, legacy hydrate, and reconcileDropsWithHead', async () => {
    const { createCartState } = await loadCart();
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    const sha1 = 'a'.repeat(40);
    const oid1 = '1'.repeat(64);
    const oid2 = '2'.repeat(64);

    // Legacy v0.5.22 payload without `op` hydrates as add
    store.set('vf_cart_v1:legacy', JSON.stringify([
      { sourceSha: sha1, sourcePath: 'clips/a.mp4', oid: oid1, size: 10, kind: 'video', checked: true },
    ]));
    const legacyCart = createCartState({ storage });
    assert.equal(legacyCart.hydrate('vf_cart_v1:legacy'), 1);
    assert.equal(legacyCart.count(), 1);
    assert.equal(legacyCart.drops().length, 0);

    const cart = createCartState({ storage });
    cart.hydrate('vf_cart_v1:ws');
    assert.equal(cart.addDrop({ path: 'clips/old.mp4', expectedOid: oid1, size: 50, kind: 'video' }), true);
    assert.equal(cart.addDrop({ path: 'clips/old.mp4', expectedOid: oid1, size: 50, kind: 'video' }), false);
    assert.equal(cart.addDrop({ path: 'clips/other.mp4', expectedOid: oid2, size: 60, kind: 'video' }), true);
    assert.equal(cart.hasDrop('clips/old.mp4', oid1), true);
    assert.equal(cart.count(), 0);
    assert.equal(cart.totalCount(), 2);
    assert.equal(cart.checkedDropCount(), 2);

    const rec = cart.reconcileDropsWithHead(sha1, [
      { path: 'clips/old.mp4', oid: oid1 },
      { path: 'clips/other.mp4', oid: '3'.repeat(64) },
    ]);
    assert.deepEqual(rec, { total: 2, valid: 1, invalid: 1 });
    assert.equal(cart.checkedDropCount(), 1);
    assert.equal(cart.clearInvalidDrops(), 1);
    assert.equal(cart.drops().length, 1);
  });
});
