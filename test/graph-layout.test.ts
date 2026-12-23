import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const loadGraphLayout = async () =>
  import(pathToFileURL(path.resolve('src/gui/graph-layout.js')).href);

function parseFixture(filename: string) {
  const raw = fs.readFileSync(path.resolve('test/fixtures', filename), 'utf8').trim();
  return raw.split('\n').map((line) => {
    const parts = line.trim().split(/\s+/);
    return { sha: parts[0], parents: parts.slice(1) };
  });
}

describe('v0.5.10 graph-layout', () => {
  it('fixed history 31c2258 keeps blue main line across the 9 orange side rows and gives 2db0e3f side line a third colour', async () => {
    const { layoutGraph } = await loadGraphLayout();
    const snaps = parseFixture('history-31c2258.txt');
    const headSha = snaps[0]!.sha!;
    assert.ok(headSha.startsWith('31c2258'));

    const res = layoutGraph(snaps, { headSha });
    assert.equal(res.mainlineConfirmed, true);
    assert.equal(res.headIndex, 0);
    assert.equal(res.rows.length, snaps.length);

    const idxB46 = res.rows.findIndex((r: { sha: string }) => r.sha.startsWith('b46a0b4'));
    const idx2db = res.rows.findIndex((r: { sha: string }) => r.sha.startsWith('2db0e3f'));
    assert.ok(idxB46 !== -1 && idx2db !== -1);
    assert.equal(idx2db - idxB46 - 1, 9);

    // Lane 0 has a blue segment for every transition from b46a0b4 to 2db0e3f,
    // and no node on lane 0 in the 9 rows between them.
    for (let r = idxB46; r < idx2db; r++) {
      const seg = res.segments.find(
        (s: { fromRow: number; fromLane: number; toLane: number; colorId: string; kind: string }) =>
          s.fromRow === r && s.fromLane === 0 && s.toLane === 0 && s.kind === 'solid',
      );
      assert.ok(seg, `expected solid lane-0 pass-through at transition ${r}`);
      assert.equal(seg.colorId, 'blue');
    }

    const sideRows = res.rows.slice(idxB46 + 1, idx2db);
    assert.equal(sideRows.length, 9);
    for (const sr of sideRows) {
      assert.notEqual(sr.lane, 0);
      assert.equal(sr.colorId, 'orange');
    }

    // Diagonal b46a0b4 -> ccd71b7 is orange
    const branchOut = res.segments.find(
      (s: { fromRow: number; parent?: string }) =>
        s.fromRow === idxB46 && s.parent?.startsWith('ccd71b7'),
    );
    assert.ok(branchOut);
    assert.equal(branchOut.colorId, 'orange');

    // Diagonal 1ef06e7 -> 2db0e3f is orange
    const idx1ef = res.rows.findIndex((r: { sha: string }) => r.sha.startsWith('1ef06e7'));
    const mergeBack = res.segments.find(
      (s: { fromRow: number; parent?: string }) =>
        s.fromRow === idx1ef && s.parent?.startsWith('2db0e3f'),
    );
    assert.ok(mergeBack);
    assert.equal(mergeBack.colorId, 'orange');

    // Side line from 2db0e3f (to 160a2eb) is neither orange nor blue
    const idx160 = res.rows.findIndex((r: { sha: string }) => r.sha.startsWith('160a2eb'));
    assert.ok(idx160 !== -1);
    const sideRow160 = res.rows[idx160];
    assert.notEqual(sideRow160.colorId, 'blue');
    assert.notEqual(sideRow160.colorId, 'orange');
  });

  it('handles linear history and independent branch without spurious connecting edges', async () => {
    const { layoutGraph } = await loadGraphLayout();
    const res = layoutGraph(
      [
        { sha: 'b1', parents: ['b0'] },
        { sha: 'b0', parents: [] },
        { sha: 'm2', parents: ['m1'] },
        { sha: 'm1', parents: [] },
      ],
      { headSha: 'm2' },
    );
    assert.equal(res.headIndex, 2);
    assert.equal(res.mainlineConfirmed, true);
    assert.equal(res.rows[2].lane, 0);
    assert.equal(res.rows[3].lane, 0);
    assert.equal(res.rows[2].colorId, 'blue');
    assert.equal(res.rows[3].colorId, 'blue');
    assert.notEqual(res.rows[0].lane, 0);
    // No segment from b0 (row 1) to m2 (row 2)
    const spurious = res.segments.filter((s: { fromRow: number }) => s.fromRow === 1);
    assert.equal(spurious.length, 0);
  });

  it('handles octopus (3 parents) and keeps node count equal to row count', async () => {
    const { layoutGraph } = await loadGraphLayout();
    const snaps = [
      { sha: 'oct', parents: ['p1', 'p2', 'p3'] },
      { sha: 'p1', parents: ['base'] },
      { sha: 'p2', parents: ['base'] },
      { sha: 'p3', parents: ['base'] },
      { sha: 'base', parents: [] },
    ];
    const res = layoutGraph(snaps, { headSha: 'oct' });
    assert.equal(res.rows.length, snaps.length);
    const out0 = res.segments.filter((s: { fromRow: number }) => s.fromRow === 0);
    assert.equal(out0.length, 3);
  });

  it('gives each missing parent its own non-overlapping dangling stub lane', async () => {
    const { layoutGraph } = await loadGraphLayout();
    const res = layoutGraph(
      [
        { sha: 'c1', parents: ['miss1', 'miss2'] },
        { sha: 'c2', parents: ['miss1'] },
      ],
      { headSha: 'c1' },
    );
    const stubs0 = res.segments.filter(
      (s: { fromRow: number; kind: string }) => s.fromRow === 0 && s.kind === 'dangling',
    );
    assert.equal(stubs0.length, 2);
    assert.notEqual(stubs0[0].toLane, stubs0[1].toLane);

    const stubs1 = res.segments.filter(
      (s: { fromRow: number; kind: string }) => s.fromRow === 1 && s.kind === 'dangling',
    );
    assert.equal(stubs1.length, 1);
  });

  it('prevents dangling stubs from colliding with solid lanes and keeps lane 0 reserved in shallow history', async () => {
    const { layoutGraph } = await loadGraphLayout();

    // Case A: m:[x, miss, s] — stub and s diagonal must not share lane 1 in row 0 transition
    const resA = layoutGraph(
      [
        { sha: 'm', parents: ['x', 'miss', 's'] },
        { sha: 'x', parents: [] },
        { sha: 's', parents: [] },
      ],
      { headSha: 'm' },
    );
    const stubA = resA.segments.find(
      (s: { fromRow: number; kind: string }) => s.fromRow === 0 && s.kind === 'dangling',
    );
    const sEdgeA = resA.segments.find(
      (s: { fromRow: number; parent?: string }) => s.fromRow === 0 && s.parent === 's',
    );
    assert.ok(stubA && sEdgeA);
    assert.notEqual(stubA.toLane, sEdgeA.toLane);

    // Case B: m:[miss, s] — own-lane stub on lane 0 and real parent s must not share lane 0
    const resB = layoutGraph(
      [
        { sha: 'm', parents: ['miss', 's'] },
        { sha: 's', parents: [] },
      ],
      { headSha: 'm' },
    );
    const stubB = resB.segments.find(
      (s: { fromRow: number; kind: string }) => s.fromRow === 0 && s.kind === 'dangling',
    );
    const sEdgeB = resB.segments.find(
      (s: { fromRow: number; parent?: string }) => s.fromRow === 0 && s.parent === 's',
    );
    assert.ok(stubB && sEdgeB);
    assert.notEqual(stubB.toLane, sEdgeB.toLane);
    assert.notEqual(sEdgeB.toLane, 0);

    // Case C: shallow history (fixture cut to 50 rows, HEAD=31c2258) — 160a2eb must not take lane 0
    const shallow = parseFixture('history-31c2258.txt').slice(0, 50);
    const resC = layoutGraph(shallow, { headSha: shallow[0]!.sha });
    const row160 = resC.rows.find((r: { sha: string }) => r.sha.startsWith('160a2eb'));
    assert.ok(row160);
    assert.notEqual(row160.lane, 0);
  });

  it('is independent of refs and subject metadata', async () => {
    const { layoutGraph } = await loadGraphLayout();
    const a = [
      { sha: 'h1', parents: ['p1', 's1'], refs: ['main'], subject: 'alpha' },
      { sha: 's1', parents: ['p1'], refs: ['feat'], subject: 'beta' },
      { sha: 'p1', parents: [], refs: [], subject: 'gamma' },
    ];
    const b = [
      { sha: 'h1', parents: ['p1', 's1'], refs: ['renamed'], subject: 'different' },
      { sha: 's1', parents: ['p1'], refs: [], subject: 'other' },
      { sha: 'p1', parents: [], refs: ['tag1'], subject: 'zzz' },
    ];
    assert.deepEqual(layoutGraph(a, { headSha: 'h1' }), layoutGraph(b, { headSha: 'h1' }));
  });

  it('handles empty list and absent headSha', async () => {
    const { layoutGraph } = await loadGraphLayout();
    const empty = layoutGraph([], { headSha: 'abc' });
    assert.deepEqual(empty.rows, []);
    assert.equal(empty.mainlineConfirmed, false);
    assert.equal(empty.headIndex, -1);

    const absent = layoutGraph(
      [
        { sha: 'a', parents: ['b'] },
        { sha: 'b', parents: [] },
      ],
      { headSha: 'not-in-list' },
    );
    assert.equal(absent.mainlineConfirmed, false);
    assert.equal(absent.headIndex, -1);
    assert.equal(absent.rows[0].lane, 0);
  });

  it('is deterministic across repeated calls', async () => {
    const { layoutGraph } = await loadGraphLayout();
    const snaps = parseFixture('history-31c2258.txt');
    const r1 = layoutGraph(snaps, { headSha: snaps[0]!.sha });
    const r2 = layoutGraph(snaps, { headSha: snaps[0]!.sha });
    assert.deepEqual(r1, r2);
  });
});
