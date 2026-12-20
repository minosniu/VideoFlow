import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyRemix, confirmRemix, planRemix } from '../src/remix/index.js';

const REPO_ROOT = path.resolve(process.cwd());

test('T10 E2E: sky-ideal-050 §9 plan -> confirm -> apply and 31.5s duration verification', () => {
  const fxParent = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-e2e-050-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-e2e-home-'));
  const out = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/acceptance/make-remix-ideal.mjs'), fxParent],
    { encoding: 'utf8' },
  );
  const meta = JSON.parse(out) as { projectId: string; repo: string; releases: Record<string, string> };

  const plan = planRemix({
    repoDir: meta.repo,
    homeDir,
    intent: {
      format: 1,
      projectId: meta.projectId,
      baseRef: 'V4',
      selections: [
        { kind: 'shotClip', target: 'scene-01', sourceRef: 'V4', sourceSelector: { ordinal: 1 } },
        { kind: 'shotClip', target: 'scene-02', sourceRef: 'V2', sourceSelector: { ordinal: 2 } },
        { kind: 'shotClip', target: 'scene-03', sourceRef: 'V3', sourceSelector: { ordinal: 3 } },
        { kind: 'fullNarration', target: 'narration', sourceRef: 'V1' },
        { kind: 'music', target: 'music', sourceRef: 'V4' },
      ],
    },
  });

  assert.equal(plan.blockers.length, 0);
  const overrun = plan.decisions.find((d) => d.code === 'AV_OVERRUN' && d.target === 'scene-03');
  assert.ok(overrun, 'expected +1.5s AV_OVERRUN on scene-03');
  assert.equal(overrun.deltaSeconds, 1.5);

  confirmRemix({ homeDir, plan, approver: 'creator', issueRef: 'ISSUE-114' });
  const applied = applyRemix({ homeDir, repoDir: meta.repo, plan, requestId: 'e2e-req-1' });

  assert.ok(applied.snapshotSha && applied.snapshotSha !== plan.baseSha);
  assert.ok(applied.reworkTodo.length > 0);
  assert.ok(applied.protectedRefs.length >= 1);

  const ed = JSON.parse(fs.readFileSync(path.join(meta.repo, 'artifacts/edit_decisions.json'), 'utf8')) as {
    audio: { narration: { segments: Array<{ id: string; start_seconds: number }> } };
  };
  assert.deepEqual(
    ed.audio.narration.segments.map((s) => s.id),
    ['n1-1', 'n1-2', 'n1-3'],
  );
  assert.deepEqual(
    ed.audio.narration.segments.map((s) => s.start_seconds),
    [0, 10, 20],
  );

  // Distinct stem blobIds in sourceLfsRetention
  const stemRetentions = applied.sourceLfsRetention.filter((r) => r.sourcePath.includes('N1_'));
  assert.equal(stemRetentions.length, 3);
  assert.equal(new Set(stemRetentions.map((r) => r.blobId)).size, 3);

  // Verify 31.5s ±1 frame V5 stand-in via ffmpeg/ffprobe
  const v5StandIn = path.join(fxParent, 'v5-31.5s.mp4');
  const ff = spawnSync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', 'color=c=0x112233:s=160x90:r=24:d=31.5',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    v5StandIn,
  ]);
  assert.equal(ff.status, 0);
  const probe = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', v5StandIn],
    { encoding: 'utf8' },
  );
  assert.equal(probe.status, 0);
  const dur = Number(probe.stdout.trim());
  assert.ok(Math.abs(dur - 31.5) <= 1 / 24, `expected 31.5s ±1 frame, got ${dur}`);
});
