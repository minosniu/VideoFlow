import assert from 'node:assert/strict';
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
});
