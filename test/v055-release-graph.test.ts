import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildReleaseGraph, formatReleaseGraphMermaid } from '../src/relations/release-graph.js';

const PROJECT_ID = 'proj-graph';
const CLI = path.resolve(process.cwd(), 'dist', 'cli.js');

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v055-test-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  return dir;
}

function git(repoDir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
}

function writeFile(repoDir: string, relPath: string, content: string): void {
  const abs = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function commitAll(repoDir: string, msg: string): string {
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-q', '--allow-empty', '-m', msg]);
  return git(repoDir, ['rev-parse', 'HEAD']);
}

function tagRelease(
  repoDir: string,
  tag: string,
  snapshotSha: string,
  options: {
    releaseId?: string;
    projectId?: string;
    attemptId?: string;
    remix?: {
      planId: string;
      planDigest: string;
      resultId: string;
      recordPath: string;
      resultPath: string;
    };
  } = {},
): void {
  const body = {
    format: 1,
    releaseId: options.releaseId ?? tag,
    projectId: options.projectId ?? PROJECT_ID,
    requestId: `req-${tag.toLowerCase()}`,
    snapshotSha,
    attemptId: options.attemptId ?? `att-${tag.toLowerCase()}`,
    finalPath: `output/${tag}.mp4`,
    finalSha256: sha256(`${tag}:${snapshotSha}`),
    bundleDigest: sha256(`bundle:${tag}:${snapshotSha}`),
    approvalRef: `approval-${tag.toLowerCase()}`,
    createdAt: '2026-12-21T00:00:00.000Z',
    ...(options.remix ? { remix: options.remix } : {}),
  };
  git(repoDir, ['tag', '-a', tag, snapshotSha, '-m', `${JSON.stringify(body)}\n`]);
}

test('V5 sample produces 5 nodes, 4 solid lines, and 4 dashed lines with narration expansion', () => {
  const repoDir = makeTempRepo();
  try {
    writeFile(repoDir, 'assets/N1_1.wav', 'n1-1');
    writeFile(repoDir, 'assets/N1_2.wav', 'n1-2');
    const v1 = commitAll(repoDir, 'V1');
    tagRelease(repoDir, 'V1', v1);

    writeFile(repoDir, 'assets/shot_b.mp4', 'b');
    const v2 = commitAll(repoDir, 'V2');
    tagRelease(repoDir, 'V2', v2);

    writeFile(repoDir, 'assets/shot_c.mp4', 'c');
    const v3 = commitAll(repoDir, 'V3');
    tagRelease(repoDir, 'V3', v3);

    writeFile(repoDir, 'assets/shot_a.mp4', 'a');
    writeFile(repoDir, 'assets/bgm.mp3', 'bgm');
    const v4 = commitAll(repoDir, 'V4');
    tagRelease(repoDir, 'V4', v4);

    const planId = 'plan-v5';
    const resultId = 'res-v5';
    const planDigest = sha256('plan-v5');
    const recordPath = `videoflow/remixes/${planId}.json`;
    const resultPath = `videoflow/remixes/${planId}/results/${resultId}.json`;

    writeFile(
      repoDir,
      recordPath,
      JSON.stringify({
        format: 1,
        planId,
        planDigest,
        attemptId: 'att-v5',
        selections: [
          {
            kind: 'fullNarration',
            target: 'narration',
            sourceReleaseId: 'V1',
            sourceSha: v1,
            sourcePath: 'artifacts/asset_manifest.json',
            narrationSegments: [
              { id: 'n1-1', path: 'assets/N1_1.wav' },
              { id: 'n1-2', path: 'assets/N1_2.wav' },
            ],
          },
          { kind: 'shotClip', target: 'scene-b', sourceReleaseId: 'V2', sourceSha: v2, sourcePath: 'assets/shot_b.mp4' },
          { kind: 'shotClip', target: 'scene-c', sourceReleaseId: 'V3', sourceSha: v3, sourcePath: 'assets/shot_c.mp4' },
          { kind: 'shotClip', target: 'scene-a', sourceReleaseId: 'V4', sourceSha: v4, sourcePath: 'assets/shot_a.mp4' },
          { kind: 'music', target: 'bgm', sourceReleaseId: 'V4', sourceSha: v4, sourcePath: 'assets/bgm.mp3' },
        ],
      }),
    );
    writeFile(
      repoDir,
      resultPath,
      JSON.stringify({
        format: 1,
        planId,
        resultId,
        attemptId: 'att-v5',
        entries: [
          { target: 'n1-1', kind: 'reuse', sourceReleaseId: 'V1', sourceSha: v1, sourcePath: 'assets/N1_1.wav' },
          { target: 'n1-2', kind: 'reuse', sourceReleaseId: 'V1', sourceSha: v1, sourcePath: 'assets/N1_2.wav' },
          { target: 'scene-b', kind: 'inherit', sourceReleaseId: 'V2', sourceSha: v2, sourcePath: 'assets/shot_b.mp4' },
          { target: 'scene-c', kind: 'reuse', sourceReleaseId: 'V3', sourceSha: v3, sourcePath: 'assets/shot_c.mp4' },
          { target: 'scene-a', kind: 'reuse', sourceReleaseId: 'V4', sourceSha: v4, sourcePath: 'assets/shot_a.mp4' },
          { target: 'bgm', kind: 'reuse', sourceReleaseId: 'V4', sourceSha: v4, sourcePath: 'assets/bgm.mp3' },
          { target: 'derived-mix', kind: 'derive', sourceReleaseId: 'V4', sourceSha: v4, sourcePath: 'assets/bgm.mp3' },
        ],
      }),
    );
    const v5 = commitAll(repoDir, 'V5');
    tagRelease(repoDir, 'V5', v5, {
      attemptId: 'att-v5',
      remix: { planId, planDigest, resultId, recordPath, resultPath },
    });

    const graph = buildReleaseGraph({ repoDir, projectId: PROJECT_ID });
    assert.deepEqual(graph.nodes.map((n) => n.releaseId), ['V1', 'V2', 'V3', 'V4', 'V5']);
    assert.deepEqual(graph.solidEdges, [
      { from: 'V1', to: 'V2' },
      { from: 'V2', to: 'V3' },
      { from: 'V3', to: 'V4' },
      { from: 'V4', to: 'V5' },
    ]);
    assert.deepEqual(graph.dashedEdges, [
      { from: 'V1', to: 'V5' },
      { from: 'V2', to: 'V5' },
      { from: 'V3', to: 'V5' },
      { from: 'V4', to: 'V5' },
    ]);

    const mermaid = formatReleaseGraphMermaid(graph);
    assert.equal(mermaid.startsWith('flowchart LR\n'), true);
    assert.equal(mermaid.includes('```'), false);
    assert.equal(mermaid.includes('V4 --> V5'), true);
    assert.equal(mermaid.includes('V4 -.-> V5'), true);
    assert.equal(mermaid.includes('|'), false);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Branch merge keeps both nearest parents and subtitles-only produces no dashed line', () => {
  const repoDir = makeTempRepo();
  try {
    writeFile(repoDir, 'a.txt', 'v1');
    const v1 = commitAll(repoDir, 'V1');
    tagRelease(repoDir, 'V1', v1);

    git(repoDir, ['checkout', '-q', '-b', 'b2', v1]);
    writeFile(repoDir, 'assets/voice.wav', 'voice');
    writeFile(repoDir, 'subs/v2.srt', 'sub');
    const v2 = commitAll(repoDir, 'V2');
    tagRelease(repoDir, 'V2', v2);

    git(repoDir, ['checkout', '-q', '-b', 'b3', v1]);
    const planId = 'plan-v3';
    const resultId = 'res-v3';
    const planDigest = sha256('plan-v3');
    const recordPath = `videoflow/remixes/${planId}.json`;
    const resultPath = `videoflow/remixes/${planId}/results/${resultId}.json`;
    writeFile(
      repoDir,
      recordPath,
      JSON.stringify({
        format: 1,
        planId,
        planDigest,
        attemptId: 'att-v3',
        selections: [
          { kind: 'shotNarration', target: 'voice', sourceReleaseId: 'V2', sourceSha: v2, sourcePath: 'assets/voice.wav' },
          { kind: 'shotNarration', target: 'sub', sourceReleaseId: 'V2', sourceSha: v2, sourcePath: 'subs/v2.srt' },
        ],
      }),
    );
    writeFile(
      repoDir,
      resultPath,
      JSON.stringify({
        format: 1,
        planId,
        resultId,
        attemptId: 'att-v3',
        entries: [
          { target: 'voice', kind: 'reuse', sourceReleaseId: 'V2', sourceSha: v2, sourcePath: 'assets/voice.wav' },
          { target: 'sub', kind: 'reuse', sourceReleaseId: 'V2', sourceSha: v2, sourcePath: 'subs/v2.srt' },
        ],
      }),
    );
    const v3 = commitAll(repoDir, 'V3');
    tagRelease(repoDir, 'V3', v3, {
      attemptId: 'att-v3',
      remix: { planId, planDigest, resultId, recordPath, resultPath },
    });

    git(repoDir, ['checkout', '-q', '-b', 'b4', v2]);
    git(repoDir, ['merge', '-q', '--no-edit', v3]);
    const v4 = git(repoDir, ['rev-parse', 'HEAD']);
    tagRelease(repoDir, 'V4', v4);

    const graph = buildReleaseGraph({ repoDir, projectId: PROJECT_ID });
    assert.deepEqual(graph.solidEdges, [
      { from: 'V1', to: 'V2' },
      { from: 'V1', to: 'V3' },
      { from: 'V2', to: 'V4' },
      { from: 'V3', to: 'V4' },
    ]);
    assert.deepEqual(graph.dashedEdges, [{ from: 'V2', to: 'V3' }]);

    // Subtitles-only branch: V5 inherits only .srt from V2 -> no dashed line
    git(repoDir, ['checkout', '-q', '-b', 'b5', v1]);
    const p5 = 'plan-v5';
    const r5 = 'res-v5';
    const d5 = sha256('plan-v5');
    writeFile(
      repoDir,
      `videoflow/remixes/${p5}.json`,
      JSON.stringify({
        format: 1,
        planId: p5,
        planDigest: d5,
        attemptId: 'att-v5',
        selections: [{ kind: 'shotNarration', target: 'sub', sourceSha: v2, sourcePath: 'subs/v2.srt' }],
      }),
    );
    writeFile(
      repoDir,
      `videoflow/remixes/${p5}/results/${r5}.json`,
      JSON.stringify({
        format: 1,
        planId: p5,
        resultId: r5,
        attemptId: 'att-v5',
        entries: [{ target: 'sub', kind: 'reuse', sourceSha: v2, sourcePath: 'subs/v2.srt' }],
      }),
    );
    const v5 = commitAll(repoDir, 'V5');
    tagRelease(repoDir, 'V5', v5, {
      attemptId: 'att-v5',
      remix: {
        planId: p5,
        planDigest: d5,
        resultId: r5,
        recordPath: `videoflow/remixes/${p5}.json`,
        resultPath: `videoflow/remixes/${p5}/results/${r5}.json`,
      },
    });

    const graph2 = buildReleaseGraph({ repoDir, projectId: PROJECT_ID });
    assert.equal(graph2.dashedEdges.some((e) => e.to === 'V5'), false);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Finding 4 merge removes transitive ancestor V1 when V2 is also a candidate', () => {
  const repoDir = makeTempRepo();
  try {
    const v1 = commitAll(repoDir, 'V1');
    tagRelease(repoDir, 'V1', v1);

    git(repoDir, ['checkout', '-q', '-b', 'feat', v1]);
    const v2 = commitAll(repoDir, 'V2');
    tagRelease(repoDir, 'V2', v2);

    // Merge feat (V2) into main (still at V1): parents of V3 are [V1, V2]
    git(repoDir, ['checkout', '-q', 'main']);
    git(repoDir, ['merge', '-q', '--no-ff', '--no-edit', 'feat']);
    const v3 = git(repoDir, ['rev-parse', 'HEAD']);
    tagRelease(repoDir, 'V3', v3);

    const graph = buildReleaseGraph({ repoDir, projectId: PROJECT_ID });
    assert.deepEqual(graph.solidEdges, [
      { from: 'V1', to: 'V2' },
      { from: 'V2', to: 'V3' },
    ]);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Edge cases: empty project, mislabelled/foreign tags, shared SHA, and CLI contract', () => {
  const repoDir = makeTempRepo();
  try {
    // Empty repo with no releases
    const empty = spawnSync(process.execPath, [CLI, 'releases', '--repo', repoDir, '--project', PROJECT_ID, '--mermaid'], {
      encoding: 'utf8',
    });
    assert.equal(empty.status, 0);
    assert.equal(empty.stdout, 'flowchart LR\n');
    assert.match(empty.stderr, /NO_RELEASES/);

    // Validation: --mermaid with --json fails
    const conflict = spawnSync(
      process.execPath,
      [CLI, 'releases', '--repo', repoDir, '--project', PROJECT_ID, '--mermaid', '--json'],
      { encoding: 'utf8' },
    );
    assert.notEqual(conflict.status, 0);

    // Add valid V1 & V2 sharing same SHA, plus mislabelled V9 and foreign V8
    const sha1 = commitAll(repoDir, 'shared');
    tagRelease(repoDir, 'V1', sha1);
    tagRelease(repoDir, 'V2', sha1);
    tagRelease(repoDir, 'V9', sha1, { releaseId: 'V4' });
    tagRelease(repoDir, 'V8', sha1, { projectId: 'other-project' });

    const graph = buildReleaseGraph({ repoDir, projectId: PROJECT_ID });
    assert.deepEqual(graph.nodes.map((n) => n.releaseId), ['V1', 'V2']);
    assert.deepEqual(graph.solidEdges, []);
    assert.ok(graph.diagnostics.some((d) => d.code === 'RELEASE_ID_MISMATCH' && d.releaseId === 'V9'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'RELEASE_PROJECT_MISMATCH' && d.releaseId === 'V8'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'NO_REMIX_REF'));

    // Uncommitted edit does not change output
    const before = spawnSync(process.execPath, [CLI, 'releases', '--repo', repoDir, '--project', PROJECT_ID, '--mermaid'], {
      encoding: 'utf8',
    });
    writeFile(repoDir, 'dirty.txt', 'uncommitted');
    const after = spawnSync(process.execPath, [CLI, 'releases', '--repo', repoDir, '--project', PROJECT_ID, '--mermaid'], {
      encoding: 'utf8',
    });
    assert.equal(before.stdout, after.stdout);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Malformed selections/entries and conflicting selections do not crash or draw false lines', () => {
  const repoDir = makeTempRepo();
  try {
    writeFile(repoDir, 'assets/a.mp4', 'a');
    const v1 = commitAll(repoDir, 'V1');
    tagRelease(repoDir, 'V1', v1);

    writeFile(repoDir, 'assets/b.mp4', 'b');
    const v2 = commitAll(repoDir, 'V2');
    tagRelease(repoDir, 'V2', v2);

    // V3: non-array selections
    const p3 = 'plan-v3';
    const r3 = 'res-v3';
    const d3 = sha256('d3');
    writeFile(repoDir, `videoflow/remixes/${p3}.json`, JSON.stringify({ format: 1, planId: p3, planDigest: d3, attemptId: 'att-v3', selections: 'bad' }));
    writeFile(repoDir, `videoflow/remixes/${p3}/results/${r3}.json`, JSON.stringify({ format: 1, planId: p3, resultId: r3, attemptId: 'att-v3', entries: [] }));
    const v3 = commitAll(repoDir, 'V3');
    tagRelease(repoDir, 'V3', v3, {
      attemptId: 'att-v3',
      remix: { planId: p3, planDigest: d3, resultId: r3, recordPath: `videoflow/remixes/${p3}.json`, resultPath: `videoflow/remixes/${p3}/results/${r3}.json` },
    });

    // V4: null element, non-string sourcePath, and two selections with conflicting sourceReleaseId
    const p4 = 'plan-v4';
    const r4 = 'res-v4';
    const d4 = sha256('d4');
    writeFile(
      repoDir,
      `videoflow/remixes/${p4}.json`,
      JSON.stringify({
        format: 1,
        planId: p4,
        planDigest: d4,
        attemptId: 'att-v4',
        selections: [
          null,
          { kind: 'shotClip', target: 'bad', sourceSha: v1, sourcePath: 123 },
          { kind: 'shotClip', target: 'dup', sourceReleaseId: 'V1', sourceSha: v1, sourcePath: 'assets/a.mp4' },
          { kind: 'shotClip', target: 'dup', sourceReleaseId: 'V2', sourceSha: v1, sourcePath: 'assets/a.mp4' },
        ],
      }),
    );
    writeFile(
      repoDir,
      `videoflow/remixes/${p4}/results/${r4}.json`,
      JSON.stringify({
        format: 1,
        planId: p4,
        resultId: r4,
        attemptId: 'att-v4',
        entries: [
          null,
          { target: 'bad', kind: 'reuse', sourceSha: v1, sourcePath: 123 },
          { target: 'dup', kind: 'reuse', sourceReleaseId: 'V1', sourceSha: v1, sourcePath: 'assets/a.mp4' },
        ],
      }),
    );
    const v4 = commitAll(repoDir, 'V4');
    tagRelease(repoDir, 'V4', v4, {
      attemptId: 'att-v4',
      remix: { planId: p4, planDigest: d4, resultId: r4, recordPath: `videoflow/remixes/${p4}.json`, resultPath: `videoflow/remixes/${p4}/results/${r4}.json` },
    });

    const graph = buildReleaseGraph({ repoDir, projectId: PROJECT_ID });
    assert.deepEqual(graph.nodes.map((n) => n.releaseId), ['V1', 'V2', 'V3', 'V4']);
    assert.deepEqual(graph.dashedEdges, []);
    assert.ok(graph.diagnostics.some((d) => d.code === 'REMIX_RECORD_INVALID' && d.releaseId === 'V3'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'REMIX_SELECTION_INVALID' && d.releaseId === 'V4'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'REMIX_ENTRY_INVALID' && d.releaseId === 'V4'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'REMIX_SELECTION_CONFLICT' && d.releaseId === 'V4'));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Real make-release-graph.mjs builds V1..V5 with 5 nodes and 8 edges, and refuses non-empty --out', () => {
  const nonEmpty = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v055-nonempty-'));
  const sentinel = path.join(nonEmpty, 'notes.txt');
  fs.writeFileSync(sentinel, 'keep me', 'utf8');
  try {
    const refused = spawnSync(process.execPath, ['scripts/acceptance/make-release-graph.mjs', '--out', nonEmpty], {
      encoding: 'utf8',
    });
    assert.notEqual(refused.status, 0);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep me');

    const built = spawnSync(process.execPath, ['scripts/acceptance/make-release-graph.mjs'], {
      encoding: 'utf8',
    });
    assert.equal(built.status, 0, built.stderr);
    const info = JSON.parse(built.stdout.trim()) as { repoDir: string; projectId: string };
    try {
      const graph = buildReleaseGraph({ repoDir: info.repoDir, projectId: info.projectId });
      assert.deepEqual(graph.nodes.map((n) => n.releaseId), ['V1', 'V2', 'V3', 'V4', 'V5']);
      assert.deepEqual(graph.solidEdges, [
        { from: 'V1', to: 'V2' },
        { from: 'V2', to: 'V3' },
        { from: 'V3', to: 'V4' },
        { from: 'V4', to: 'V5' },
      ]);
      assert.deepEqual(graph.dashedEdges, [
        { from: 'V1', to: 'V5' },
        { from: 'V2', to: 'V5' },
        { from: 'V3', to: 'V5' },
        { from: 'V4', to: 'V5' },
      ]);
    } finally {
      fs.rmSync(info.repoDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(nonEmpty, { recursive: true, force: true });
  }
});

test('Evidence, scope, stability, and compatibility checks', () => {
  const repoDir = makeTempRepo();
  try {
    writeFile(repoDir, 'assets/a.mp4', 'a');
    const v1 = commitAll(repoDir, 'V1');
    tagRelease(repoDir, 'V1', v1);

    writeFile(repoDir, 'assets/b.mp4', 'b');
    const v2 = commitAll(repoDir, 'V2');
    tagRelease(repoDir, 'V2', v2);

    // Shared SHA for V3 & V4 (ambiguous for SHA-only lookup)
    writeFile(repoDir, 'assets/c.mp4', 'c');
    const v34 = commitAll(repoDir, 'V34');
    tagRelease(repoDir, 'V3', v34);
    tagRelease(repoDir, 'V4', v34);

    // Moved tag V5 (points to v2 but body claims v1)
    const movedBody = {
      format: 1,
      releaseId: 'V5',
      projectId: PROJECT_ID,
      requestId: 'req-v5',
      snapshotSha: v1,
      attemptId: 'att-v5',
      finalPath: 'output/V5.mp4',
      finalSha256: sha256(`V5:${v1}`),
      bundleDigest: sha256(`bundle:V5:${v1}`),
      approvalRef: 'approval-v5',
      createdAt: '2026-12-21T00:00:00.000Z',
    };
    git(repoDir, ['tag', '-a', 'V5', v2, '-m', `${JSON.stringify(movedBody)}\n`]);

    // V6: tests mismatched plan/result/attempt, unknown/conflicting release ID,
    // SHA-only (1 match=V1, 0 match=deadbeef..., multi match=v34), source-less entry
    const p6 = 'plan-v6';
    const r6 = 'res-v6';
    const d6 = sha256('d6');
    const record6Path = `videoflow/remixes/${p6}.json`;
    const result6Path = `videoflow/remixes/${p6}/results/${r6}.json`;
    writeFile(
      repoDir,
      record6Path,
      JSON.stringify({
        format: 1,
        planId: p6,
        planDigest: d6,
        attemptId: 'att-v6',
        selections: [
          { kind: 'shotClip', target: 'sha-one', sourceSha: v1, sourcePath: 'assets/a.mp4' },
          { kind: 'shotClip', target: 'sha-zero', sourceSha: '0'.repeat(40), sourcePath: 'assets/a.mp4' },
          { kind: 'shotClip', target: 'sha-multi', sourceSha: v34, sourcePath: 'assets/c.mp4' },
          { kind: 'shotClip', target: 'unknown-rel', sourceReleaseId: 'V99', sourceSha: v1, sourcePath: 'assets/a.mp4' },
          { kind: 'shotClip', target: 'conflict-rel', sourceReleaseId: 'V1', sourceSha: v1, sourcePath: 'assets/a.mp4' },
        ],
      }),
    );
    writeFile(
      repoDir,
      result6Path,
      JSON.stringify({
        format: 1,
        planId: p6,
        resultId: r6,
        attemptId: 'att-v6',
        entries: [
          { target: 'sha-one', kind: 'reuse', sourceSha: v1, sourcePath: 'assets/a.mp4' },
          { target: 'sha-zero', kind: 'reuse', sourceSha: '0'.repeat(40), sourcePath: 'assets/a.mp4' },
          { target: 'sha-multi', kind: 'reuse', sourceSha: v34, sourcePath: 'assets/c.mp4' },
          { target: 'unknown-rel', kind: 'reuse', sourceReleaseId: 'V99', sourceSha: v1, sourcePath: 'assets/a.mp4' },
          { target: 'conflict-rel', kind: 'reuse', sourceReleaseId: 'V2', sourceSha: v1, sourcePath: 'assets/a.mp4' },
          { target: 'no-source', kind: 'reuse' },
        ],
      }),
    );
    // Unrelated candidate result in same directory must be ignored
    writeFile(repoDir, `videoflow/remixes/${p6}/results/old-candidate.json`, '{"format":1}');
    const v6 = commitAll(repoDir, 'V6');
    tagRelease(repoDir, 'V6', v6, {
      attemptId: 'att-v6',
      remix: { planId: p6, planDigest: d6, resultId: r6, recordPath: record6Path, resultPath: result6Path },
    });

    // V7: mismatched planDigest
    const p7 = 'plan-v7';
    const r7 = 'res-v7';
    writeFile(repoDir, `videoflow/remixes/${p7}.json`, JSON.stringify({ format: 1, planId: p7, planDigest: sha256('wrong'), attemptId: 'att-v7', selections: [] }));
    writeFile(repoDir, `videoflow/remixes/${p7}/results/${r7}.json`, JSON.stringify({ format: 1, planId: p7, resultId: r7, attemptId: 'att-v7', entries: [] }));
    const v7 = commitAll(repoDir, 'V7');
    tagRelease(repoDir, 'V7', v7, {
      attemptId: 'att-v7',
      remix: { planId: p7, planDigest: sha256('expected'), resultId: r7, recordPath: `videoflow/remixes/${p7}.json`, resultPath: `videoflow/remixes/${p7}/results/${r7}.json` },
    });

    // V8: mismatched resultId
    const p8 = 'plan-v8';
    const r8 = 'res-v8';
    const d8 = sha256('d8');
    writeFile(repoDir, `videoflow/remixes/${p8}.json`, JSON.stringify({ format: 1, planId: p8, planDigest: d8, attemptId: 'att-v8', selections: [] }));
    writeFile(repoDir, `videoflow/remixes/${p8}/results/${r8}.json`, JSON.stringify({ format: 1, planId: p8, resultId: 'other-res', attemptId: 'att-v8', entries: [] }));
    const v8 = commitAll(repoDir, 'V8');
    tagRelease(repoDir, 'V8', v8, {
      attemptId: 'att-v8',
      remix: { planId: p8, planDigest: d8, resultId: r8, recordPath: `videoflow/remixes/${p8}.json`, resultPath: `videoflow/remixes/${p8}/results/${r8}.json` },
    });

    const graph = buildReleaseGraph({ repoDir, projectId: PROJECT_ID });
    assert.deepEqual(graph.dashedEdges, [{ from: 'V1', to: 'V6' }]);
    assert.ok(graph.diagnostics.some((d) => d.code === 'RELEASE_INVALID' && d.releaseId === 'V5'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'REMIX_SOURCE_UNPUBLISHED' && d.releaseId === 'V6'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'REMIX_SOURCE_AMBIGUOUS' && d.releaseId === 'V6'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'REMIX_SOURCE_RELEASE_UNKNOWN' && d.releaseId === 'V6'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'REMIX_SOURCE_RELEASE_CONFLICT' && d.releaseId === 'V6'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'REMIX_ENTRY_INCOMPLETE' && d.releaseId === 'V6'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'REMIX_RECORD_MISMATCH' && d.releaseId === 'V7'));
    assert.ok(graph.diagnostics.some((d) => d.code === 'REMIX_RESULT_MISMATCH' && d.releaseId === 'V8'));

    // Uncommitted edits to the remix files themselves must not affect the graph
    const statusBefore = git(repoDir, ['status', '--short']);
    const headBefore = git(repoDir, ['rev-parse', 'HEAD']);
    const refsBefore = git(repoDir, ['show-ref']);
    const runMain = spawnSync(process.execPath, [CLI, 'releases', '--repo', repoDir, '--project', PROJECT_ID, '--mermaid'], { encoding: 'utf8' });
    assert.equal(runMain.status, 0);
    assert.equal(git(repoDir, ['status', '--short']), statusBefore);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), headBefore);
    assert.equal(git(repoDir, ['show-ref']), refsBefore);

    // Byte-identical output across branches
    git(repoDir, ['checkout', '-q', '-b', 'alt', v1]);
    const runAlt = spawnSync(process.execPath, [CLI, 'releases', '--repo', repoDir, '--project', PROJECT_ID, '--mermaid'], { encoding: 'utf8' });
    assert.equal(runAlt.status, 0);
    assert.equal(runAlt.stdout, runMain.stdout);
    git(repoDir, ['checkout', '-q', 'main']);

    // Edit remix result file in working tree without committing -> output unchanged
    writeFile(repoDir, result6Path, '{"format":1,"corrupt":true}');
    const runDirty = spawnSync(process.execPath, [CLI, 'releases', '--repo', repoDir, '--project', PROJECT_ID, '--mermaid'], { encoding: 'utf8' });
    assert.equal(runDirty.status, 0);
    assert.equal(runDirty.stdout, runMain.stdout);

    // CLI compatibility: missing --project fails; default count and --json still work
    const missingProj = spawnSync(process.execPath, [CLI, 'releases', '--repo', repoDir, '--mermaid'], { encoding: 'utf8' });
    assert.notEqual(missingProj.status, 0);
    const defaultOut = spawnSync(process.execPath, [CLI, 'releases', '--repo', repoDir, '--project', PROJECT_ID], { encoding: 'utf8' });
    assert.equal(defaultOut.status, 0);
    assert.match(defaultOut.stdout.trim(), /^\d+$/);
    const jsonOut = spawnSync(process.execPath, [CLI, 'releases', '--repo', repoDir, '--project', PROJECT_ID, '--json'], { encoding: 'utf8' });
    assert.equal(jsonOut.status, 0);
    const parsedJson = JSON.parse(jsonOut.stdout) as { format: number; items: unknown[] };
    assert.equal(parsedJson.format, 1);
    assert.ok(Array.isArray(parsedJson.items));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
