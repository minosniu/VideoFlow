import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
// @ts-expect-error runtime ESM import of browser module
import { createLatestGate } from '../../src/gui/api-client.js';
// @ts-expect-error runtime ESM import of browser module
import { buildCompareView, filterAssets } from '../../src/gui/readonly-view.js';

describe('v0.5.25 T2: GUI compare model (G1)', () => {
  it('G1: buildCompareView excludes invalid paths from both sides, counts other, preserves A/B SHAs', () => {
    const aSha = 'a'.repeat(40);
    const bSha = 'b'.repeat(40);
    const resp = {
      sha: bSha,
      allAssets: [
        { path: 'same.mp4', oid: '1'.repeat(64), size: 10, kind: 'video', localAvailable: true, diffStatus: 'same' },
        { path: 'added.bin', oid: '2'.repeat(64), size: 20, kind: 'other', localAvailable: true, diffStatus: 'only_in_target' },
        {
          path: 'mod.mp4',
          oid: '3'.repeat(64),
          size: 30,
          kind: 'video',
          localAvailable: true,
          diffStatus: 'modified',
          baseOid: '4'.repeat(64),
          baseSize: 40,
          baseLocalAvailable: false,
        },
        { path: 'bad-a.mp4', oid: '5'.repeat(64), size: 50, kind: 'video', localAvailable: true, diffStatus: 'only_in_target' },
      ],
      onlyInBase: [
        { path: 'del.mp4', oid: '6'.repeat(64), size: 60, kind: 'video', localAvailable: false },
        { path: 'bad-b.mp4', oid: '7'.repeat(64), size: 70, kind: 'video', localAvailable: true },
      ],
      invalid: [{ path: 'bad-b.mp4', reason: 'INVALID_POINTER' }],
      baseInvalid: [{ path: 'bad-a.mp4', reason: 'INVALID_POINTER' }],
    };

    const view = buildCompareView(resp, { aSha, bSha });
    assert.deepEqual(view.counts, { added: 1, deleted: 1, modified: 1, same: 1 });
    assert.equal(view.rows.length, 4);
    assert.equal(view.invalid.length, 2);
    assert.deepEqual(
      view.invalid.map((i: { path: string; side: string; sha: string }) => [i.path, i.side, i.sha]),
      [
        ['bad-a.mp4', 'A', aSha],
        ['bad-b.mp4', 'B', bSha],
      ],
    );
    const mod = view.rows.find((r: { path: string }) => r.path === 'mod.mp4');
    assert.equal(mod.sha, bSha);
    assert.deepEqual(mod.base, { sha: aSha, oid: '4'.repeat(64), size: 40, localAvailable: false });
    const del = view.rows.find((r: { path: string }) => r.path === 'del.mp4');
    assert.equal(del.sha, aSha);
    assert.equal(del.diffStatus, 'only_in_base');
    assert.equal(del.localAvailable, false);
  });

  it('G1-4: createLatestGate drops out-of-order responses', () => {
    const gate = createLatestGate();
    const t1 = gate.next();
    const t2 = gate.next();
    assert.equal(gate.isCurrent(t1), false);
    assert.equal(gate.isCurrent(t2), true);
  });

  it('G1: filterAssets supports diff=only_in_base and showSame=false', () => {
    const items = [
      { path: 'a.mp4', kind: 'video', diffStatus: 'same' },
      { path: 'b.mp4', kind: 'video', diffStatus: 'only_in_base' },
      { path: 'c.mp4', kind: 'video', diffStatus: 'only_in_target' },
      { path: 'd.mp4', kind: 'video', diffStatus: 'modified' },
    ];
    assert.equal(filterAssets(items, { showSame: false }).rows.length, 3);
    assert.deepEqual(
      filterAssets(items, { diff: 'only_in_base', showSame: false }).rows.map((r: { path: string }) => r.path),
      ['b.mp4'],
    );
    assert.deepEqual(
      filterAssets(items, { diff: 'same', showSame: false }).rows.map((r: { path: string }) => r.path),
      ['a.mp4'],
    );
  });
});
