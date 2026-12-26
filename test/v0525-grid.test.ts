import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
// @ts-expect-error runtime ESM import of browser module
import { createReviewGrid } from '../../src/gui/review-grid.js';

const mk = (n: number, kind = 'video') => ({
  sha: String(n).repeat(40),
  path: `shots/c${n}.mp4`,
  oid: String(n).repeat(64),
  size: n * 100,
  kind,
});

describe('v0.5.25 T4: review-grid.js (G2, G6, G10)', () => {
  it('G2: capacity 1->2->3->4, rejects 5th and other kind, addMany is atomic', () => {
    const grid = createReviewGrid({ capacity: 4 });
    assert.equal(grid.add(mk(0, 'other')).reason, 'UNSUPPORTED_KIND');

    assert.equal(grid.add(mk(1)).ok, true);
    assert.equal(grid.view().effective, 'single');

    assert.equal(grid.add(mk(2)).ok, true);
    assert.equal(grid.view().effective, 'cols');

    assert.equal(grid.add(mk(3)).ok, true);
    assert.equal(grid.view().effective, 'quad');
    assert.deepEqual(grid.view().disabledLayouts, ['cols', 'rows']);

    // Duplicate focuses existing item
    const dup = grid.add(mk(1));
    assert.equal(dup.ok, false);
    assert.equal(dup.reason, 'DUPLICATE');
    assert.equal(grid.view().focusedId, dup.id);

    // 2 new items into 1 free slot -> unchanged
    const full = grid.addMany([mk(4), mk(5)]);
    assert.equal(full.ok, false);
    assert.equal(full.reason, 'FULL');
    assert.equal(grid.view().count, 3);

    // 1 existing + 1 new -> adds only the new item
    const partial = grid.addMany([mk(2), mk(4)]);
    assert.equal(partial.ok, true);
    assert.equal(partial.addedIds.length, 1);
    assert.equal(grid.view().count, 4);

    // 5th add rejected
    assert.equal(grid.add(mk(5)).reason, 'FULL');
    assert.equal(grid.view().count, 4);
  });

  it('G6 & G10: move swaps items preserving identity and focus; manual layout falls back to auto', () => {
    const grid = createReviewGrid({ capacity: 4 });
    const a = grid.add(mk(1));
    const b = grid.add(mk(2));
    assert.equal(grid.setLayout('cols').ok, true);
    assert.equal(grid.move(a.id, 1), true);
    const v = grid.view();
    assert.equal(v.slots[0].item.id, b.id);
    assert.equal(v.slots[1].item.id, a.id);
    assert.equal(v.focusedId, a.id);

    // Adding 3rd item exceeds cols capacity -> falls back to auto (quad)
    grid.add(mk(3));
    assert.equal(grid.view().layout, 'auto');
    assert.equal(grid.view().effective, 'quad');
  });

  it('G10: escape unzooms first, then exits', () => {
    const grid = createReviewGrid({ capacity: 4 });
    const a = grid.add(mk(1));
    assert.equal(grid.zoom(a.id), true);
    assert.equal(grid.escape(), 'unzoomed');
    assert.equal(grid.view().zoomedId, null);
    assert.equal(grid.escape(), 'exit');
  });
});
