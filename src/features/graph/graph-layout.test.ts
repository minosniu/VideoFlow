import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const loadGraphLayout = async () =>
  import(pathToFileURL(path.join(process.cwd(), 'src', 'features', 'graph', 'gui', 'index.js')).href);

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

  it('v0.5.11 layoutReuseCorridor assigns non-overlapping lanes', async () => {
    const { layoutReuseCorridor } = await loadGraphLayout();
    const rows = new Map([
      ['a', 0],
      ['b', 1],
      ['c', 2],
      ['d', 3],
    ]);
    const res = layoutReuseCorridor(rows, [
      { from: 'a', to: 'c' },
      { from: 'b', to: 'd' },
      { from: 'd', to: 'd', dangling: true },
    ]);
    assert.equal(res.corridorLanes, 2);
    assert.equal(res.paths.length, 3);
    const ac = res.paths.find((p: { edgeKey: string }) => p.edgeKey === 'a->c');
    const bd = res.paths.find((p: { edgeKey: string }) => p.edgeKey === 'b->d');
    assert.ok(ac && bd);
    assert.notEqual(ac.corridorLane, bd.corridorLane);
  });

  it('v0.5.17 U1: merges two adjacent releases with 2 tags each', async () => {
    const { buildUnifiedGraph } = await loadGraphLayout();
    const commits = [
      { sha: 's2', parents: ['s1'], subject: 'second' },
      { sha: 's1', parents: [], subject: 'first' },
    ];
    const releaseData = {
      nodes: [
        { id: 'n0', tag: 'v1.0', sha: 's1', tagOid: 'o0' },
        { id: 'n1', tag: 'v1.0-rc', sha: 's1', tagOid: 'o1' },
        { id: 'n2', tag: 'v2.0', sha: 's2', tagOid: 'o2' },
        { id: 'n3', tag: 'v2.0-final', sha: 's2', tagOid: 'o3' },
      ],
      ancestryEdges: [
        { from: 'n0', to: 'n2' },
        { from: 'n0', to: 'n3' },
        { from: 'n1', to: 'n2' },
        { from: 'n1', to: 'n3' },
      ],
      reuseEdges: [],
      diagnostics: [],
    };
    const u = buildUnifiedGraph(commits, releaseData, 'releases');
    assert.deepEqual(u.commits.map((c: { sha: string }) => c.sha), ['s2', 's1']);
    assert.deepEqual(u.commits[0].parents, ['s1']);
    assert.deepEqual(u.tagsBySha.get('s1'), [
      { tag: 'v1.0', tagOid: 'o0' },
      { tag: 'v1.0-rc', tagOid: 'o1' },
    ]);
  });

  it('v0.5.17 U2: connects releases across hidden intermediates with solid segments', async () => {
    const { buildUnifiedGraph, layoutGraph } = await loadGraphLayout();
    const commits = [
      { sha: 'c4', parents: ['c3'] },
      { sha: 'c3', parents: ['c2'] },
      { sha: 'c2', parents: ['c1'] },
      { sha: 'c1', parents: [] },
    ];
    const releaseData = {
      nodes: [
        { id: 'n0', tag: 'v1', sha: 'c2', tagOid: 'o0' },
        { id: 'n1', tag: 'v2', sha: 'c4', tagOid: 'o1' },
      ],
      ancestryEdges: [{ from: 'n0', to: 'n1' }],
      reuseEdges: [],
      diagnostics: [],
    };
    const u = buildUnifiedGraph(commits, releaseData, 'releases');
    assert.deepEqual(u.commits.map((c: { sha: string }) => c.sha), ['c4', 'c2']);
    assert.deepEqual(u.commits[0].parents, ['c2']);
    const laid = layoutGraph(u.commits, { headSha: 'c4' });
    assert.ok(laid.segments.every((s: { kind: string }) => s.kind === 'solid'));
  });

  it('v0.5.17 U3: branch and merge across releases', async () => {
    const { buildUnifiedGraph, layoutGraph } = await loadGraphLayout();
    const commits = [
      { sha: 's4', parents: ['s2', 's3'] },
      { sha: 's3', parents: ['s1'] },
      { sha: 's2', parents: ['s1'] },
      { sha: 's1', parents: [] },
    ];
    const releaseData = {
      nodes: [
        { id: 'n0', tag: 'V1', sha: 's1', tagOid: 'o0' },
        { id: 'n1', tag: 'V2', sha: 's2', tagOid: 'o1' },
        { id: 'n2', tag: 'V3', sha: 's3', tagOid: 'o2' },
        { id: 'n3', tag: 'V4', sha: 's4', tagOid: 'o3' },
      ],
      ancestryEdges: [
        { from: 'n0', to: 'n1' },
        { from: 'n0', to: 'n2' },
        { from: 'n1', to: 'n3' },
        { from: 'n2', to: 'n3' },
      ],
      reuseEdges: [],
      diagnostics: [],
    };
    const u = buildUnifiedGraph(commits, releaseData, 'releases');
    assert.deepEqual(u.commits[0].parents, ['s2', 's3']);
    const laid = layoutGraph(u.commits, { headSha: 's4' });
    assert.ok(laid.segments.every((s: { kind: string }) => s.kind === 'solid'));
  });

  it('v0.5.17 U4: merges reuse edges and dedupes items while removing self-loops', async () => {
    const { buildUnifiedGraph } = await loadGraphLayout();
    const commits = [
      { sha: 's2', parents: ['s1'] },
      { sha: 's1', parents: [] },
    ];
    const releaseData = {
      nodes: [
        { id: 'n0', tag: 'v1a', sha: 's1', tagOid: 'o0' },
        { id: 'n1', tag: 'v1b', sha: 's1', tagOid: 'o1' },
        { id: 'n2', tag: 'v2', sha: 's2', tagOid: 'o2' },
      ],
      ancestryEdges: [{ from: 'n0', to: 'n2' }],
      reuseEdges: [
        { from: 'n0', to: 'n2', items: [{ ownerSha: 's1', target: 'a.mp4', sourceTag: 'v1a' }] },
        { from: 'n1', to: 'n2', items: [{ ownerSha: 's1', target: 'a.mp4', sourceTag: 'v1b' }, { ownerSha: 's1', target: 'b.mp4', sourceTag: 'v1b' }] },
        { from: 'n0', to: 'n1', items: [{ ownerSha: 's1', target: 'self.mp4' }] },
      ],
      diagnostics: [],
    };
    const u = buildUnifiedGraph(commits, releaseData, 'releases');
    assert.equal(u.reuseEdges.length, 1);
    assert.equal(u.reuseEdges[0].from, 's1');
    assert.equal(u.reuseEdges[0].to, 's2');
    assert.equal(u.reuseEdges[0].items.length, 2);
    assert.equal(u.reuseEdges[0].items[0].sourceTag, 'v1a');
  });

  it('v0.5.17 U5: omits reuse edge with invisible endpoint and keeps AMBIGUOUS_SOURCE_TAG', async () => {
    const { buildUnifiedGraph } = await loadGraphLayout();
    const commits = [{ sha: 's1', parents: [] }];
    const releaseData = {
      nodes: [
        { id: 'n0', tag: 'v1', sha: 's1', tagOid: 'o0' },
        { id: 'n1', tag: 'ghost', sha: 'missing', tagOid: 'o1' },
      ],
      ancestryEdges: [],
      reuseEdges: [{ from: 'n1', to: 'n0', items: [] }],
      diagnostics: [{ code: 'AMBIGUOUS_SOURCE_TAG', sha: 's1' }],
    };
    const u = buildUnifiedGraph(commits, releaseData, 'releases');
    assert.equal(u.reuseEdges.length, 0);
    assert.deepEqual(u.diagnostics, [{ code: 'AMBIGUOUS_SOURCE_TAG', sha: 's1' }]);
  });

  it('v0.5.17 U6: zero releases returns empty commits and headIndex -1', async () => {
    const { buildUnifiedGraph, layoutGraph } = await loadGraphLayout();
    const u = buildUnifiedGraph([{ sha: 's1', parents: [] }], { nodes: [], ancestryEdges: [], reuseEdges: [], diagnostics: [] }, 'releases');
    assert.deepEqual(u.commits, []);
    const laid = layoutGraph(u.commits, { headSha: 's1' });
    assert.equal(laid.headIndex, -1);
  });

  it('v0.5.17 U7: attaches tags by full SHA even when 7-char prefixes collide', async () => {
    const { buildUnifiedGraph } = await loadGraphLayout();
    const sA = 'abcdef1aaaa';
    const sB = 'abcdef1bbbb';
    const u = buildUnifiedGraph(
      [{ sha: sA, parents: [] }, { sha: sB, parents: [] }],
      { nodes: [{ id: 'n0', tag: 'vA', sha: sA, tagOid: 'o0' }], ancestryEdges: [], reuseEdges: [], diagnostics: [] },
      'all',
    );
    assert.equal(u.tagsBySha.get(sA)?.length, 1);
    assert.equal(u.tagsBySha.get(sB), undefined);
  });

  it('v0.5.17 U8: pure function does not mutate inputs across toggles', async () => {
    const { buildUnifiedGraph } = await loadGraphLayout();
    const commits = [{ sha: 's2', parents: ['s1'] }, { sha: 's1', parents: [] }];
    const releaseData = {
      nodes: [{ id: 'n0', tag: 'v1', sha: 's1', tagOid: 'o0' }],
      ancestryEdges: [],
      reuseEdges: [],
      diagnostics: [],
      snapshotReuse: { edges: [], diagnostics: [] },
    };
    const origCommits = structuredClone(commits);
    const origRel = structuredClone(releaseData);
    const a1 = buildUnifiedGraph(commits, releaseData, 'all');
    buildUnifiedGraph(commits, releaseData, 'releases');
    const a2 = buildUnifiedGraph(commits, releaseData, 'all');
    assert.deepEqual(commits, origCommits);
    assert.deepEqual(releaseData, origRel);
    assert.notEqual(a1.commits[0].parents, commits[0]!.parents);
    assert.notEqual(a2.commits[0].parents, a1.commits[0].parents);
  });

  it('v0.5.17 U9: unreleased headSha yields headIndex -1 and mainlineConfirmed false', async () => {
    const { buildUnifiedGraph, layoutGraph } = await loadGraphLayout();
    const u = buildUnifiedGraph(
      [{ sha: 'head', parents: ['s1'] }, { sha: 's1', parents: [] }],
      { nodes: [{ id: 'n0', tag: 'v1', sha: 's1', tagOid: 'o0' }], ancestryEdges: [], reuseEdges: [], diagnostics: [] },
      'releases',
    );
    const laid = layoutGraph(u.commits, { headSha: 'head' });
    assert.equal(laid.headIndex, -1);
    assert.equal(laid.mainlineConfirmed, false);
  });

  it('v0.5.17 U10: all mode keeps dangling snapshot reuse edge and corridor key', async () => {
    const { buildUnifiedGraph, layoutReuseCorridor } = await loadGraphLayout();
    const u = buildUnifiedGraph(
      [{ sha: 's1', parents: [] }],
      {
        nodes: [],
        snapshotReuse: {
          edges: [{ from: 'missing', to: 's1', dangling: true, items: [] }],
          diagnostics: [],
        },
      },
      'all',
    );
    assert.equal(u.reuseEdges.length, 1);
    assert.equal(u.reuseEdges[0].dangling, true);
    const corridor = layoutReuseCorridor(new Map([['s1', 0]]), u.reuseEdges);
    assert.equal(corridor.paths[0].edgeKey, 'missing->s1:dangling');
  });

  it('v0.5.17 static guards: unified render path, no graphMode/releaseGraphToSnapshots, refreshGraph guards', () => {
    const guiDir = path.resolve(process.cwd(), 'src/gui');
    const graphGuiDir = path.resolve(process.cwd(), 'src/features/graph/gui');
    for (const dir of [guiDir, graphGuiDir]) {
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.js') && !file.endsWith('.html')) continue;
        const content = fs.readFileSync(path.join(dir, file), 'utf8');
        assert.equal(content.includes('graphMode'), false, `${file} must not reference graphMode`);
        assert.equal(content.includes('releaseGraphToSnapshots'), false, `${file} must not reference releaseGraphToSnapshots`);
      }
    }
    const html = fs.readFileSync(path.join(guiDir, 'index.html'), 'utf8');
    const renderStart = html.indexOf('function renderGraph()');
    assert.ok(renderStart !== -1, 'renderGraph not found');
    const renderEnd = html.indexOf('async function selectCommit', renderStart);
    const renderSlice = html.slice(renderStart, renderEnd);
    assert.equal((renderSlice.match(/buildUnifiedGraph\(/g) ?? []).length, 1);
    assert.equal((renderSlice.match(/layoutGraph\(/g) ?? []).length, 1);
    assert.equal((renderSlice.match(/svg\.setAttribute\('id', 'graph-svg'\)/g) ?? []).length, 1);

    const drawStart = html.indexOf('function drawGraphSvg()');
    const drawEnd = html.indexOf('function updateSelection', drawStart);
    const drawSlice = html.slice(drawStart, drawEnd);
    assert.equal(drawSlice.includes('currentReuseEdges[i]'), false, 'drawGraphSvg must not index currentReuseEdges[i]');

    const modal = fs.readFileSync(path.join(guiDir, 'release-modal.js'), 'utf8');
    assert.equal(modal.includes('loadSnapshots'), false);
    assert.equal(modal.includes('loadReleases'), false);

    assert.equal(html.includes('createGraphRefresher('), true, 'refreshGraph must use createGraphRefresher');
    const revSync = fs.readFileSync(path.join(graphGuiDir, 'revision-sync.js'), 'utf8');
    assert.equal(revSync.includes('if (mySeq !== seq)'), true, 'createGraphRefresher must check seq');
    const saveStart = html.indexOf("$('save-confirm').addEventListener");
    const saveEnd = html.indexOf('async function refreshGraph', saveStart);
    const saveSlice = html.slice(saveStart, saveEnd);
    assert.equal(saveSlice.includes('refreshGraph('), true, 'save handler must call refreshGraph');
  });
});
