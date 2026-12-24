import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { assetKindFromPath } from '../src/git/snapshots.js';

const loadGui = async (file: string) =>
  import(pathToFileURL(path.resolve('src/gui', file)).href);

describe('P1: pure UI state modules and asset kind', () => {
  it('assetKindFromPath maps image/video/audio/other', () => {
    assert.equal(assetKindFromPath('frames/a.png'), 'image');
    assert.equal(assetKindFromPath('frames/a.JPG'), 'image');
    assert.equal(assetKindFromPath('clips/b.mp4'), 'video');
    assert.equal(assetKindFromPath('audio/c.wav'), 'audio');
    assert.equal(assetKindFromPath('data/d.bin'), 'other');
  });

  it('layoutGraph handles merge (2 edges), octopus (3 edges), and missing parent stub', async () => {
    const { layoutGraph } = await loadGui('graph-layout.js');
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
    const { createCartState } = await loadGui('cart-state.js');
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
    const { resolveGraphView } = await loadGui('graph-layout.js');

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
    } = await loadGui('graph-state.js');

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
});
