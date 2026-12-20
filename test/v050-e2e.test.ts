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
    cuts: Array<{ scene_id: string; path: string; start_seconds: number; duration_seconds: number }>;
    audio: {
      narration: { segments: Array<{ id: string; path: string; start_seconds: number }> };
      music: { path: string };
    };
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

  // Render V5 stand-in from actual edit_decisions.json cuts[] (A1 10s, B2 10s, C3 extended +1.5s -> 11.5s)
  // plus N1 stems delayed at 0/10/20s and M4 music bed.
  const v5StandIn = path.join(fxParent, 'v5-31.5s.mp4');
  const clipA = path.join(meta.repo, ed.cuts[0]!.path);
  const clipB = path.join(meta.repo, ed.cuts[1]!.path);
  const clipC = path.join(meta.repo, ed.cuts[2]!.path);
  const nar1 = path.join(meta.repo, ed.audio.narration.segments[0]!.path);
  const nar2 = path.join(meta.repo, ed.audio.narration.segments[1]!.path);
  const nar3 = path.join(meta.repo, ed.audio.narration.segments[2]!.path);
  const music = path.join(meta.repo, ed.audio.music.path);

  const filter = [
    '[0:v]tpad=stop_mode=clone:stop_duration=1,trim=duration=10,setpts=PTS-STARTPTS[v0]',
    '[1:v]trim=duration=10,setpts=PTS-STARTPTS[v1]',
    '[2:v]tpad=stop_mode=clone:stop_duration=1.5,trim=duration=11.5,setpts=PTS-STARTPTS[v2]',
    '[v0][v1][v2]concat=n=3:v=1:a=0[vout]',
    '[3:a]adelay=0|0[a1]',
    '[4:a]adelay=10000|10000[a2]',
    '[5:a]adelay=20000|20000[a3]',
    '[6:a]atrim=duration=31.5,volume=0.2[am]',
    '[a1][a2][a3][am]amix=inputs=4:duration=longest:normalize=0,atrim=duration=31.5[aout]',
  ].join(';');

  const ff = spawnSync('ffmpeg', [
    '-y',
    '-i', clipA,
    '-i', clipB,
    '-i', clipC,
    '-i', nar1,
    '-i', nar2,
    '-i', nar3,
    '-i', music,
    '-filter_complex', filter,
    '-map', '[vout]',
    '-map', '[aout]',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-t', '31.5',
    v5StandIn,
  ], { encoding: 'utf8' });
  assert.equal(ff.status, 0, `ffmpeg render failed: ${ff.stderr}`);

  const probe = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', v5StandIn],
    { encoding: 'utf8' },
  );
  assert.equal(probe.status, 0);
  const dur = Number(probe.stdout.trim());
  assert.ok(Math.abs(dur - 31.5) <= 1 / 24, `expected 31.5s ±1 frame, got ${dur}`);

  // Sample frames at 5 / 15 / 25 / 31s and verify dominant color matches A1 / B2 / C3 / C3
  const sampleRgb = (sec: number): [number, number, number] => {
    const raw = execFileSync('ffmpeg', [
      '-v', 'error',
      '-ss', String(sec),
      '-i', v5StandIn,
      '-vf', 'scale=1:1',
      '-frames:v', '1',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      '-',
    ]);
    assert.equal(raw.length, 3);
    return [raw[0]!, raw[1]!, raw[2]!];
  };

  const [r5, g5, b5] = sampleRgb(5);
  assert.ok(r5 > 180 && g5 < 80 && b5 < 80, `5s expected A1 red, got rgb(${r5},${g5},${b5})`);

  const [r15, g15, b15] = sampleRgb(15);
  assert.ok(g15 > 120 && r15 < 80 && b15 < 80, `15s expected B2 green, got rgb(${r15},${g15},${b15})`);

  const [r25, g25, b25] = sampleRgb(25);
  assert.ok(b25 > 180 && r25 < 80, `25s expected C3 blue, got rgb(${r25},${g25},${b25})`);

  const [r31, g31, b31] = sampleRgb(31);
  assert.ok(b31 > 180 && r31 < 80, `31s expected C3 blue, got rgb(${r31},${g31},${b31})`);
});
