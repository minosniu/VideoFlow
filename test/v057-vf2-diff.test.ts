import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.js';
import { diffRevisions, type EditDiffResult } from '../src/edit/diff.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeTempRepo(prefix: string): { repoDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  return {
    repoDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function commitAll(repoDir: string, message: string): string {
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', message]);
  return git(repoDir, ['rev-parse', 'HEAD']);
}

test('VF-2: identical bytes with different evidence source reported as source_changed', () => {
  const fx = makeTempRepo('vf2-same-bytes-');
  try {
    fs.mkdirSync(path.join(fx.repoDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(fx.repoDir, 'assets/clip.mp4'), 'same-bytes', 'utf8');
    writeJson(path.join(fx.repoDir, 'videoflow/evidence/ev-1.json'), {
      format: 1,
      kind: 'videoflow.evidence',
      action: 'import',
      source: { sha: '1'.repeat(40), path: 'exports/v1.mp4', releaseId: 'V1' },
      use: { path: 'assets/clip.mp4' },
    });
    const shaA = commitAll(fx.repoDir, 'A');

    writeJson(path.join(fx.repoDir, 'videoflow/evidence/ev-1.json'), {
      format: 1,
      kind: 'videoflow.evidence',
      action: 'import',
      source: { sha: '2'.repeat(40), path: 'exports/v2.mp4', releaseId: 'V2' },
      use: { path: 'assets/clip.mp4' },
    });
    const shaB = commitAll(fx.repoDir, 'B');

    const diff = diffRevisions(fx.repoDir, shaA, shaB);
    const clipEntry = diff.files.find((f) => f.path === 'assets/clip.mp4');
    assert.ok(clipEntry);
    assert.equal(clipEntry.status, 'source_changed');
  } finally {
    fx.cleanup();
  }
});

test('VF-2: scene reorder vs cut reorder reported separately', () => {
  const fx = makeTempRepo('vf2-reorder-');
  try {
    writeJson(path.join(fx.repoDir, 'artifacts/scene_plan.json'), {
      scenes: [{ id: 'scene-01' }, { id: 'scene-02' }],
    });
    writeJson(path.join(fx.repoDir, 'artifacts/edit_decisions.json'), {
      cuts: [
        { id: 'cut-01', source: 'a.mp4', in_seconds: 0, out_seconds: 3, speed: 1 },
        { id: 'cut-02', source: 'b.mp4', in_seconds: 3, out_seconds: 6, speed: 1 },
      ],
    });
    const shaA = commitAll(fx.repoDir, 'A');

    // Only scenes reordered; cuts stay in same order.
    writeJson(path.join(fx.repoDir, 'artifacts/scene_plan.json'), {
      scenes: [{ id: 'scene-02' }, { id: 'scene-01' }],
    });
    const shaB = commitAll(fx.repoDir, 'B');

    const diff = diffRevisions(fx.repoDir, shaA, shaB);
    assert.equal('reordered' in diff.scenes && diff.scenes.reordered, true);
    assert.equal(diff.cuts.status === 'ok' && diff.cuts.order.reordered, false);
  } finally {
    fx.cleanup();
  }
});

test('VF-2: two missing IDs are listed side by side as ambiguous, never paired', () => {
  const fx = makeTempRepo('vf2-ambiguous-');
  try {
    writeJson(path.join(fx.repoDir, 'artifacts/edit_decisions.json'), {
      cuts: [{ source: 'a.mp4', in_seconds: 0, out_seconds: 2 }],
    });
    const shaA = commitAll(fx.repoDir, 'A');

    writeJson(path.join(fx.repoDir, 'artifacts/edit_decisions.json'), {
      cuts: [{ source: 'a.mp4', in_seconds: 0, out_seconds: 2.5 }],
    });
    const shaB = commitAll(fx.repoDir, 'B');

    const diff = diffRevisions(fx.repoDir, shaA, shaB);
    assert.equal(diff.cuts.status, 'ok');
    if (diff.cuts.status === 'ok') {
      assert.equal(diff.cuts.order.fromOrder.length, 0);
      assert.equal(diff.cuts.order.toOrder.length, 0);
      assert.equal(diff.cuts.order.ambiguous.from.length, 1);
      assert.equal(diff.cuts.order.ambiguous.to.length, 1);
      assert.equal(diff.cuts.changes.length, 0);
    }
  } finally {
    fx.cleanup();
  }
});

test('VF-2: one side missing edit_decisions is not treated as an empty timeline', () => {
  const fx = makeTempRepo('vf2-one-sided-');
  try {
    writeJson(path.join(fx.repoDir, 'artifacts/scene_plan.json'), {
      scenes: [{ id: 'scene-01' }],
    });
    const shaA = commitAll(fx.repoDir, 'A without edit_decisions');

    writeJson(path.join(fx.repoDir, 'artifacts/edit_decisions.json'), {
      cuts: [{ id: 'cut-01', source: 'a.mp4', in_seconds: 0, out_seconds: 2 }],
    });
    const shaB = commitAll(fx.repoDir, 'B with edit_decisions');

    const diff = diffRevisions(fx.repoDir, shaA, shaB);
    assert.equal(diff.cuts.status, 'skipped_one_sided');
    assert.deepEqual(diff.cuts.missingOn, ['from']);
    assert.ok(diff.info.some((n) => n.code === 'ONE_SIDED_CAPABILITY'));
  } finally {
    fx.cleanup();
  }
});

test('VF-2: AV/music overrun is informational only and vf diff V4 V5 --json works', async () => {
  const fx = makeTempRepo('vf2-v4-v5-');
  try {
    writeJson(path.join(fx.repoDir, 'artifacts/edit_decisions.json'), {
      cuts: [
        { id: 'cut-01', role: 'visual', source: 'v4_s1.mp4', in_seconds: 0, out_seconds: 3, speed: 1 },
        { id: 'cut-02', role: 'visual', source: 'v4_s2.mp4', in_seconds: 3, out_seconds: 6, speed: 1 },
      ],
    });
    const shaV4 = commitAll(fx.repoDir, 'V4');
    git(fx.repoDir, ['tag', 'V4', shaV4]);

    writeJson(path.join(fx.repoDir, 'artifacts/edit_decisions.json'), {
      cuts: [
        { id: 'cut-01', role: 'visual', source: 'v4_s1.mp4', in_seconds: 0, out_seconds: 3, speed: 1 },
        { id: 'cut-02', role: 'visual', source: 'v2_s2.mp4', in_seconds: 3, out_seconds: 6, speed: 1.5 },
        { id: 'nar-01', role: 'narration', source: 'v1_nar.wav', in_seconds: 4, out_seconds: 7.5 },
        { id: 'mus-01', role: 'music', source: 'v4_mus.wav', in_seconds: 0, out_seconds: 10 },
      ],
    });
    const shaV5 = commitAll(fx.repoDir, 'V5');
    git(fx.repoDir, ['tag', 'V5', shaV5]);

    const res = await runCli(['diff', 'V4', 'V5', '--repo', fx.repoDir, '--json']);
    assert.equal(res.exitCode, 0, res.stderr);
    const parsed = JSON.parse(res.stdout) as EditDiffResult;
    assert.equal(parsed.cuts.status, 'ok');
    if (parsed.cuts.status === 'ok') {
      assert.ok(parsed.cuts.changes.some((c) => c.id === 'cut-02' && c.field === 'source'));
      assert.ok(parsed.cuts.changes.some((c) => c.id === 'cut-02' && c.field === 'speed'));
    }
    assert.ok(parsed.info.some((n) => n.code === 'AV_OVERRUN'));
    assert.ok(parsed.info.some((n) => n.code === 'MUSIC_OVERRUN'));
  } finally {
    fx.cleanup();
  }
});
