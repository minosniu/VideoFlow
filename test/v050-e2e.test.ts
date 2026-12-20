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
      resolutions: {
        'AV_OVERRUN:scene-03': 'extend_still',
        SUBTITLES: 'reuse_source_subtitles',
        TEXT_CHANGE: 'keep_source_text',
      },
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
    cuts: Array<{ id?: string; source?: string; in_seconds?: number; out_seconds?: number }>;
    audio: {
      narration: { segments: Array<{ asset_id: string; start_seconds: number; end_seconds: number }> };
      music: { asset_id: string };
    };
  };
  const manifest = JSON.parse(fs.readFileSync(path.join(meta.repo, 'artifacts/asset_manifest.json'), 'utf8')) as {
    assets: Array<{ id: string; type: string; path: string }>;
  };
  assert.deepEqual(
    ed.audio.narration.segments.map((s) => s.asset_id),
    ['n1-1', 'n1-2', 'n1-3'],
  );
  assert.deepEqual(
    ed.audio.narration.segments.map((s) => s.start_seconds),
    [0, 10, 20],
  );
  assert.equal(ed.cuts[2]!.out_seconds, 11.5);

  // Distinct stem blobIds in sourceLfsRetention
  const stemRetentions = applied.sourceLfsRetention.filter((r) => r.sourcePath.includes('N1_'));
  assert.equal(stemRetentions.length, 3);
  assert.equal(new Set(stemRetentions.map((r) => r.blobId)).size, 3);

  // Render V5 stand-in from actual native edit_decisions.json cuts[] (A1 10s, B2 10s, C3 extended -> 11.5s)
  // plus N1 stems delayed at 0/10/20s and M4 music bed.
  const v5StandIn = path.join(fxParent, 'v5-31.5s.mp4');
  const clipA = path.join(meta.repo, ed.cuts[0]!.source!);
  const clipB = path.join(meta.repo, ed.cuts[1]!.source!);
  const clipC = path.join(meta.repo, ed.cuts[2]!.source!);
  const narById = new Map(manifest.assets.filter((a) => a.type === 'narration').map((a) => [a.id, a.path]));
  const nar1 = path.join(meta.repo, narById.get(ed.audio.narration.segments[0]!.asset_id)!);
  const nar2 = path.join(meta.repo, narById.get(ed.audio.narration.segments[1]!.asset_id)!);
  const nar3 = path.join(meta.repo, narById.get(ed.audio.narration.segments[2]!.asset_id)!);
  const musicAsset = manifest.assets.find((a) => a.id === ed.audio.music.asset_id)!;
  const music = path.join(meta.repo, musicAsset.path);

  const d0 = (ed.cuts[0]!.out_seconds ?? 10) - (ed.cuts[0]!.in_seconds ?? 0);
  const d1 = (ed.cuts[1]!.out_seconds ?? 10) - (ed.cuts[1]!.in_seconds ?? 0);
  const d2 = (ed.cuts[2]!.out_seconds ?? 11.5) - (ed.cuts[2]!.in_seconds ?? 0);
  const expectedTotal = d0 + d1 + d2;

  const filter = [
    `[0:v]tpad=stop_mode=clone:stop_duration=1,trim=duration=${d0},setpts=PTS-STARTPTS[v0]`,
    `[1:v]trim=duration=${d1},setpts=PTS-STARTPTS[v1]`,
    `[2:v]tpad=stop_mode=clone:stop_duration=${overrun.deltaSeconds ?? 0},trim=duration=${d2},setpts=PTS-STARTPTS[v2]`,
    '[v0][v1][v2]concat=n=3:v=1:a=0[vout]',
    '[3:a]adelay=0|0[a1]',
    `[4:a]adelay=${Math.round(d0 * 1000)}|${Math.round(d0 * 1000)}[a2]`,
    `[5:a]adelay=${Math.round((d0 + d1) * 1000)}|${Math.round((d0 + d1) * 1000)}[a3]`,
    `[6:a]atrim=duration=${expectedTotal},volume=0.2[am]`,
    `[a1][a2][a3][am]amix=inputs=4:duration=longest:normalize=0,atrim=duration=${expectedTotal}[aout]`,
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
  assert.ok(Math.abs(dur - expectedTotal) <= 1 / 24, `expected ${expectedTotal}s ±1 frame, got ${dur}`);

  // Sample frames at 5 / 15 / 25 / 31s and verify exact fixture colors (±20 tolerance)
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
  const assertColorNear = (sec: number, label: string, expected: [number, number, number], tol = 20): void => {
    const actual = sampleRgb(sec);
    for (let i = 0; i < 3; i += 1) {
      assert.ok(
        Math.abs(actual[i]! - expected[i]!) <= tol,
        `${sec}s expected ${label} rgb(${expected.join(',')}) ±${tol}, got rgb(${actual.join(',')})`,
      );
    }
  };

  assertColorNear(5, 'A1', [255, 0, 0]);
  assertColorNear(15, 'B2', [0, 170, 0]);
  assertColorNear(25, 'C3', [0, 136, 255]);
  assertColorNear(31, 'C3', [0, 136, 255]);
});
