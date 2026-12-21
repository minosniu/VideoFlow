import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { planRemix } from '../src/remix/plan.js';
import { ensureProjectState, writeGeneration } from '../src/state/store.js';

function makeNativeRepo(options: {
  scenes: Array<{ id: string; duration_seconds: number }>;
  cuts: Array<Record<string, unknown>>;
  narrationSegments: Array<Record<string, unknown>>;
}): { repoDir: string; homeDir: string; sha: string; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v053-l6-'));
  const repoDir = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'artifacts', 'scene_plan.json'),
    JSON.stringify({ scenes: options.scenes }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'artifacts', 'edit_decisions.json'),
    JSON.stringify({
      cuts: options.cuts,
      audio: { narration: { segments: options.narrationSegments } },
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'artifacts', 'asset_manifest.json'),
    JSON.stringify({
      assets: [
        ...options.scenes.map((s) => ({
          id: `clip_${s.id}`,
          scene_id: s.id,
          type: 'video',
          path: `assets/${s.id}.mp4`,
          duration_seconds: s.duration_seconds,
        })),
        ...options.narrationSegments.map((n) => ({
          id: n.asset_id,
          scene_id: n.scene_id,
          type: 'narration',
          path: `assets/${String(n.asset_id)}.wav`,
          duration_seconds: Number(n.end_seconds) - Number(n.start_seconds),
        })),
      ],
    }),
    'utf8',
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  ensureProjectState(homeDir, 'proj-l6');
  writeGeneration(homeDir, 'proj-l6', 0);
  return { repoDir, homeDir, sha, root };
}

test('v0.5.3 L6: native cuts without scene_id detect late narration +2s overrun', () => {
  const { repoDir, homeDir, sha, root } = makeNativeRepo({
    scenes: [
      { id: 'scene-01', duration_seconds: 10 },
      { id: 'scene-02', duration_seconds: 10 },
    ],
    cuts: [
      { id: 'cut-1', source: 'assets/scene-01.mp4', in_seconds: 0, out_seconds: 10 },
      { id: 'cut-2', source: 'assets/scene-02.mp4', in_seconds: 0, out_seconds: 10 },
    ],
    narrationSegments: [
      { asset_id: 'n1', scene_id: 'scene-01', start_seconds: 0, end_seconds: 5 },
      { asset_id: 'n2', scene_id: 'scene-02', start_seconds: 13, end_seconds: 22 },
    ],
  });
  try {
    const plan = planRemix({
      repoDir,
      homeDir,
      intent: {
        format: 1,
        projectId: 'proj-l6',
        baseRef: sha,
        selections: [
          { kind: 'shotClip', target: 'scene-01', sourceRef: sha },
          { kind: 'shotClip', target: 'scene-02', sourceRef: sha },
          { kind: 'fullNarration', target: 'narration', sourceRef: sha },
        ],
        resolutions: { 'AV_OVERRUN:scene-02': 'extend_still' },
      },
    });
    const overrun = plan.decisions.find((d) => d.code === 'AV_OVERRUN' && d.target === 'scene-02');
    assert.ok(overrun, 'expected AV_OVERRUN on scene-02');
    assert.equal(overrun.deltaSeconds, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v0.5.3 L6: split cuts without scene_id block with SCENE_START_UNKNOWN', () => {
  const { repoDir, homeDir, sha, root } = makeNativeRepo({
    scenes: [
      { id: 'scene-01', duration_seconds: 10 },
      { id: 'scene-02', duration_seconds: 10 },
    ],
    cuts: [
      { id: 'cut-1', source: 'assets/scene-01.mp4', in_seconds: 0, out_seconds: 10 },
      { id: 'cut-2a', source: 'assets/scene-02.mp4', in_seconds: 0, out_seconds: 5 },
      { id: 'cut-2b', source: 'assets/scene-02.mp4', in_seconds: 5, out_seconds: 10 },
    ],
    narrationSegments: [
      { asset_id: 'n1', scene_id: 'scene-01', start_seconds: 0, end_seconds: 5 },
      { asset_id: 'n2', scene_id: 'scene-02', start_seconds: 10, end_seconds: 15 },
    ],
  });
  try {
    const plan = planRemix({
      repoDir,
      homeDir,
      intent: {
        format: 1,
        projectId: 'proj-l6',
        baseRef: sha,
        selections: [
          { kind: 'shotClip', target: 'scene-01', sourceRef: sha },
          { kind: 'shotClip', target: 'scene-02', sourceRef: sha },
          { kind: 'fullNarration', target: 'narration', sourceRef: sha },
        ],
      },
    });
    assert.ok(
      plan.blockers.some((b) => b.code === 'SCENE_START_UNKNOWN'),
      `expected SCENE_START_UNKNOWN, got ${JSON.stringify(plan.blockers)}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v0.5.3 L6: unknown scene start blocks with SCENE_START_UNKNOWN', () => {
  const { repoDir, homeDir, sha, root } = makeNativeRepo({
    scenes: [{ id: 'scene-01', duration_seconds: 10 }],
    cuts: [{ id: 'cut-1', source: 'assets/scene-01.mp4', in_seconds: 0, out_seconds: 10 }],
    narrationSegments: [
      { asset_id: 'n-missing', scene_id: 'scene-99', start_seconds: 0, end_seconds: 5 },
    ],
  });
  try {
    const plan = planRemix({
      repoDir,
      homeDir,
      intent: {
        format: 1,
        projectId: 'proj-l6',
        baseRef: sha,
        selections: [
          { kind: 'shotClip', target: 'scene-01', sourceRef: sha },
          { kind: 'shotClip', target: 'scene-02', sourceRef: sha },
          { kind: 'fullNarration', target: 'narration', sourceRef: sha },
        ],
      },
    });
    assert.ok(
      plan.blockers.some((b) => b.code === 'SCENE_START_UNKNOWN'),
      `expected SCENE_START_UNKNOWN, got ${JSON.stringify(plan.blockers)}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
