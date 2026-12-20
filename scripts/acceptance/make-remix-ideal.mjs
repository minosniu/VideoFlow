#!/usr/bin/env node
// Builds the compliant offline fixture `sky-ideal-050` (V1..V4) for v0.5.0 §9 acceptance.
// Uses ffmpeg solid-colour video clips and sine-wave audio stems. Simulation only; not paid generation.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VF = path.join(ROOT, 'dist', 'cli.js');
const PROJECT_ID = 'sky-ideal-050';

const COLORS = {
  A1: '0xff0000',
  B1: '0x00ff00',
  B2: '0x00aa00',
  B3: '0x007700',
  B4: '0x004400',
  C1: '0x0000ff',
  C3: '0x0088ff',
  C4: '0x0044aa',
};

const FREQS = {
  N1_1: 261.63,
  N1_2: 293.66,
  N1_3: 329.63,
  N2_1: 349.23,
  N2_2: 392.0,
  N2_3: 440.0,
  N4_1: 493.88,
  N4_2: 523.25,
  N4_3: 587.33,
  M1: 196.0,
  M3: 220.0,
  M4: 246.94,
};

function run(cmd, args, cwd, extraEnv = {}) {
  const result = spawnSync(cmd, args, {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function makeClip(outPath, colorHex, durationSec) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  run(
    'ffmpeg',
    [
      '-y',
      '-f', 'lavfi',
      '-i', `color=c=${colorHex}:s=320x180:r=24:d=${durationSec}`,
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      outPath,
    ],
    ROOT,
  );
}

function makePng(outPath, colorHex) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  run(
    'ffmpeg',
    ['-y', '-f', 'lavfi', '-i', `color=c=${colorHex}:s=320x180:d=1`, '-frames:v', '1', outPath],
    ROOT,
  );
}

function makeTone(outPath, freqHz, durationSec) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  run(
    'ffmpeg',
    [
      '-y',
      '-f', 'lavfi',
      '-i', `sine=frequency=${freqHz}:duration=${durationSec}`,
      '-ar', '16000',
      '-ac', '1',
      outPath,
    ],
    ROOT,
  );
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function git(repo, args) {
  return run('git', ['-C', repo, ...args], repo).trim();
}

function buildRelease(repo, releaseId, scenes, narrationSegments, musicPath, musicDuration, extraUnused = {}, startSha = undefined) {
  const scenePlan = {
    project_id: PROJECT_ID,
    release_id: releaseId,
    scenes: scenes.map((s, idx) => {
      const start = scenes.slice(0, idx).reduce((acc, x) => acc + x.duration, 0);
      return {
        id: s.id,
        script_section_id: `sec-${idx + 1}`,
        logical_scene_id: s.logicalSceneId,
        order: idx + 1,
        start_seconds: start,
        end_seconds: start + s.duration,
        duration_seconds: s.duration,
        visual: s.visual,
        clip: s.clip,
        narration_text: s.text,
      };
    }),
  };
  const assetManifest = {
    project_id: PROJECT_ID,
    release_id: releaseId,
    assets: {
      shots: scenes.map((s) => ({
        scene_id: s.id,
        path: s.clip,
        thumbnail_path: s.visual,
        duration_seconds: s.duration,
      })),
      narration: narrationSegments.map((n) => ({
        id: n.id,
        scene_id: n.sceneId,
        path: n.path,
        start_seconds: n.start,
        duration_seconds: n.duration,
      })),
      music: { path: musicPath, duration_seconds: musicDuration },
      unused: extraUnused,
    },
  };
  const omManifest = {
    version: '1.0',
    assets: [
      ...scenes.map((s, idx) => ({
        id: `vis-${idx + 1}`,
        scene_id: s.id,
        type: 'video',
        source_tool: 'local-ffmpeg',
        path: s.clip,
        duration_seconds: s.duration,
      })),
      ...narrationSegments.map((n) => ({
        id: n.id,
        scene_id: n.sceneId,
        type: 'narration',
        source_tool: 'local-ffmpeg',
        path: n.path,
        duration_seconds: n.duration,
      })),
      { id: 'music-1', scene_id: 'scene-01', type: 'music', source_tool: 'local-ffmpeg', path: musicPath, duration_seconds: musicDuration },
      { id: 'sub-1', scene_id: 'scene-01', type: 'subtitle', source_tool: 'local-ffmpeg', path: 'assets/subtitles.srt' },
    ],
  };
  const scriptDoc = {
    project_id: PROJECT_ID,
    release_id: releaseId,
    sections: scenes.map((s, idx) => ({ id: `sec-${idx + 1}`, text: s.text })),
  };
  writeJson(path.join(repo, 'decision_log.json'), {
    project_id: PROJECT_ID,
    release_id: releaseId,
    decisions: [{ category: 'approval_policy', decision_id: `dec-${releaseId.toLowerCase()}` }],
  });
  fs.mkdirSync(path.join(repo, 'assets'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'assets', 'subtitles.srt'),
    '1\n00:00:00,000 --> 00:00:09,000\n第一镜字幕\n',
    'utf8',
  );
  for (const stage of ['script', 'scene_plan', 'assets', 'edit', 'compose', 'publish']) {
    writeJson(path.join(repo, `checkpoint_${stage}.json`), {
      version: '1.0',
      project_id: PROJECT_ID,
      pipeline_type: 'animated-explainer',
      stage,
      status: 'completed',
      timestamp: '2026-12-20T00:00:00Z',
      checkpoint_policy: 'guided',
      human_approval_required: ['script', 'scene_plan', 'assets', 'publish'].includes(stage),
      human_approved: ['script', 'scene_plan', 'assets', 'publish'].includes(stage),
      artifacts: {},
    });
  }
  const editDecisions = {
    project_id: PROJECT_ID,
    release_id: releaseId,
    cuts: scenes.map((s, idx) => ({
      scene_id: s.id,
      path: s.clip,
      start_seconds: scenes.slice(0, idx).reduce((acc, x) => acc + x.duration, 0),
      duration_seconds: s.duration,
    })),
    audio: {
      narration: {
        segments: narrationSegments.map((n) => ({
          id: n.id,
          scene_id: n.sceneId,
          path: n.path,
          start_seconds: n.start,
          duration_seconds: n.duration,
        })),
      },
      music: { path: musicPath, duration_seconds: musicDuration },
    },
  };

  const nativeEditDecisions = {
    version: '1.0',
    cuts: scenes.map((s, idx) => ({
      id: `cut${idx + 1}`,
      source: s.clip,
      in_seconds: 0,
      out_seconds: s.duration,
      layer: 'primary',
      speed: 1,
      transition_in: 'cut',
      transition_duration: 0,
      reason: s.text,
    })),
    render_runtime: 'ffmpeg',
    renderer_family: 'animation-first',
    composition_mode: 'atelier',
    audio: {
      narration: {
        segments: narrationSegments.map((n) => ({
          asset_id: n.id,
          start_seconds: n.start,
          end_seconds: Number((n.start + n.duration).toFixed(3)),
        })),
      },
      music: { asset_id: 'music-1', volume: 0.15, fade_in_seconds: 0.5, fade_out_seconds: 1.0, ducking: false },
    },
    subtitles: { enabled: true, source: 'assets/subtitles.srt' },
  };

  writeJson(path.join(repo, 'scene_plan.json'), scenePlan);
  writeJson(path.join(repo, 'asset_manifest.json'), assetManifest);
  writeJson(path.join(repo, 'edit_decisions.json'), editDecisions);
  writeJson(path.join(repo, 'artifacts', 'scene_plan.json'), scenePlan);
  writeJson(path.join(repo, 'artifacts', 'asset_manifest.json'), { ...omManifest, version: '1.0' });
  writeJson(path.join(repo, 'artifacts', 'edit_decisions.json'), nativeEditDecisions);
  writeJson(path.join(repo, 'artifacts', 'script.json'), scriptDoc);
  writeJson(path.join(repo, 'videoflow', 'identity', `${releaseId}.json`), {
    format: 1,
    projectId: PROJECT_ID,
    changeId: `chg-${releaseId.toLowerCase()}`,
    runId: `run-${releaseId.toLowerCase()}`,
    mappings: scenes.map((s, idx) => ({
      logicalSceneId: s.logicalSceneId,
      sceneId: s.id,
      sectionId: `sec-${idx + 1}`,
      path: 'artifacts/scene_plan.json',
      pointer: `/scenes/${idx}`,
      evidence: [`artifacts/scene_plan.json#/scenes/${idx}/id`],
      order: idx + 1,
    })),
  });
  if (startSha) {
    writeJson(path.join(repo, 'videoflow', 'attempts', `${releaseId}.json`), {
      format: 1,
      projectId: PROJECT_ID,
      attemptId: `att-${releaseId.toLowerCase()}`,
      releaseId,
      startSha,
    });
  }

  const finalPath = 'assets/final.mp4';
  if (!fs.existsSync(path.join(repo, finalPath))) {
    makeClip(path.join(repo, finalPath), '0x112233', 30);
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', `release ${releaseId}`]);
  const sha = git(repo, ['rev-parse', 'HEAD']);
  const finalSha256 = createHash('sha256')
    .update(fs.readFileSync(path.join(repo, finalPath)))
    .digest('hex');
  const tagBody = {
    format: 1,
    projectId: PROJECT_ID,
    releaseId,
    requestId: `req-${releaseId.toLowerCase()}`,
    attemptId: `att-${releaseId.toLowerCase()}`,
    snapshotSha: sha,
    finalPath,
    finalSha256,
    bundleDigest: finalSha256,
    approvalRef: `fixture-approval-${releaseId.toLowerCase()}`,
    ...(startSha ? { startSha } : {}),
    createdAt: new Date().toISOString(),
  };
  git(repo, [
    'tag',
    '-a',
    releaseId,
    sha,
    '-m',
    `${JSON.stringify(tagBody, null, 2)}\n`,
  ]);
  return sha;
}

function main() {
  const outArg = process.argv[2];
  const baseDir = outArg ? path.resolve(outArg) : fs.mkdtempSync(path.join(os.tmpdir(), 'vf-sky-ideal-050-'));
  fs.mkdirSync(baseDir, { recursive: true });
  const repo = path.join(baseDir, PROJECT_ID);
  fs.mkdirSync(repo, { recursive: true });

  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'VideoFlow Fixture']);
  git(repo, ['config', 'user.email', 'fixture@videoflow.local']);
  git(repo, ['lfs', 'install', '--local']);
  git(repo, ['lfs', 'track', '*.mp4', '*.wav', '*.png']);

  const assets = path.join(repo, 'assets');
  // Visuals
  for (const [key, color] of Object.entries(COLORS)) {
    makePng(path.join(assets, `${key}.png`), color);
  }
  // Clips (V1 durations for 1-suffix, 10s for V2-V4 variants)
  makeClip(path.join(assets, 'A1.mp4'), COLORS.A1, 9);
  makeClip(path.join(assets, 'B1.mp4'), COLORS.B1, 9.5);
  makeClip(path.join(assets, 'C1.mp4'), COLORS.C1, 11.5);
  makeClip(path.join(assets, 'B2.mp4'), COLORS.B2, 10);
  makeClip(path.join(assets, 'B3.mp4'), COLORS.B3, 10);
  makeClip(path.join(assets, 'B4.mp4'), COLORS.B4, 10);
  makeClip(path.join(assets, 'C3.mp4'), COLORS.C3, 10);
  makeClip(path.join(assets, 'C4.mp4'), COLORS.C4, 10);

  // Narration stems (N1: 8.5 / 9.0 / 11.5s per Planner matrix)
  makeTone(path.join(assets, 'N1_1.wav'), FREQS.N1_1, 8.5);
  makeTone(path.join(assets, 'N1_2.wav'), FREQS.N1_2, 9.0);
  makeTone(path.join(assets, 'N1_3.wav'), FREQS.N1_3, 11.5);
  makeTone(path.join(assets, 'N2_1.wav'), FREQS.N2_1, 9.0);
  makeTone(path.join(assets, 'N2_2.wav'), FREQS.N2_2, 9.0);
  makeTone(path.join(assets, 'N2_3.wav'), FREQS.N2_3, 9.0);
  makeTone(path.join(assets, 'N4_1.wav'), FREQS.N4_1, 9.0);
  makeTone(path.join(assets, 'N4_2.wav'), FREQS.N4_2, 9.0);
  makeTone(path.join(assets, 'N4_3.wav'), FREQS.N4_3, 9.0);

  // Music stems
  makeTone(path.join(assets, 'M1.wav'), FREQS.M1, 30);
  makeTone(path.join(assets, 'M3.wav'), FREQS.M3, 30);
  makeTone(path.join(assets, 'M4.wav'), FREQS.M4, 35);

  const v1 = buildRelease(
    repo,
    'V1',
    [
      { id: 'scene-01', logicalSceneId: 'logical-01', duration: 9, visual: 'assets/A1.png', clip: 'assets/A1.mp4', text: 'Shot 1 V1' },
      { id: 'scene-02', logicalSceneId: 'logical-02', duration: 9.5, visual: 'assets/B1.png', clip: 'assets/B1.mp4', text: 'Shot 2 V1' },
      { id: 'scene-03', logicalSceneId: 'logical-03', duration: 11.5, visual: 'assets/C1.png', clip: 'assets/C1.mp4', text: 'Shot 3 V1' },
    ],
    [
      { id: 'n1-1', sceneId: 'scene-01', path: 'assets/N1_1.wav', start: 0, duration: 8.5 },
      { id: 'n1-2', sceneId: 'scene-02', path: 'assets/N1_2.wav', start: 9, duration: 9.0 },
      { id: 'n1-3', sceneId: 'scene-03', path: 'assets/N1_3.wav', start: 18.5, duration: 11.5 },
    ],
    'assets/M1.wav',
    30,
  );
  const v2 = buildRelease(
    repo,
    'V2',
    [
      { id: 'scene-01', logicalSceneId: 'logical-01', duration: 10, visual: 'assets/A1.png', clip: 'assets/A1.mp4', text: 'Shot 1 V2' },
      { id: 'scene-02', logicalSceneId: 'logical-02', duration: 10, visual: 'assets/B2.png', clip: 'assets/B2.mp4', text: 'Shot 2 V2' },
      { id: 'scene-03', logicalSceneId: 'logical-03', duration: 10, visual: 'assets/C1.png', clip: 'assets/C1.mp4', text: 'Shot 3 V2' },
    ],
    [
      { id: 'n2-1', sceneId: 'scene-01', path: 'assets/N2_1.wav', start: 0, duration: 9.0 },
      { id: 'n2-2', sceneId: 'scene-02', path: 'assets/N2_2.wav', start: 10, duration: 9.0 },
      { id: 'n2-3', sceneId: 'scene-03', path: 'assets/N2_3.wav', start: 20, duration: 9.0 },
    ],
    'assets/M1.wav',
    30,
    {},
    v1,
  );
  const v3 = buildRelease(
    repo,
    'V3',
    [
      { id: 'scene-01', logicalSceneId: 'logical-01', duration: 10, visual: 'assets/A1.png', clip: 'assets/A1.mp4', text: 'Shot 1 V3' },
      { id: 'scene-02', logicalSceneId: 'logical-02', duration: 10, visual: 'assets/B3.png', clip: 'assets/B3.mp4', text: 'Shot 2 V3' },
      { id: 'scene-03', logicalSceneId: 'logical-03', duration: 10, visual: 'assets/C3.png', clip: 'assets/C3.mp4', text: 'Shot 3 V3' },
    ],
    [
      { id: 'n2-1', sceneId: 'scene-01', path: 'assets/N2_1.wav', start: 0, duration: 9.0 },
      { id: 'n2-2', sceneId: 'scene-02', path: 'assets/N2_2.wav', start: 10, duration: 9.0 },
      { id: 'n2-3', sceneId: 'scene-03', path: 'assets/N2_3.wav', start: 20, duration: 9.0 },
    ],
    'assets/M3.wav',
    30,
    {},
    v2,
  );
  const v4 = buildRelease(
    repo,
    'V4',
    [
      { id: 'scene-01', logicalSceneId: 'logical-01', duration: 10, visual: 'assets/A1.png', clip: 'assets/A1.mp4', text: 'Shot 1 V4' },
      { id: 'scene-02', logicalSceneId: 'logical-02', duration: 10, visual: 'assets/B4.png', clip: 'assets/B4.mp4', text: 'Shot 2 V4' },
      { id: 'scene-03', logicalSceneId: 'logical-03', duration: 10, visual: 'assets/C4.png', clip: 'assets/C4.mp4', text: 'Shot 3 V4' },
    ],
    [
      { id: 'n4-1', sceneId: 'scene-01', path: 'assets/N4_1.wav', start: 0, duration: 9.0 },
      { id: 'n4-2', sceneId: 'scene-02', path: 'assets/N4_2.wav', start: 10, duration: 9.0 },
      { id: 'n4-3', sceneId: 'scene-03', path: 'assets/N4_3.wav', start: 20, duration: 9.0 },
    ],
    'assets/M4.wav',
    35,
    { retainedOldCopies: ['assets/B2.mp4', 'assets/C3.mp4'] },
    v3,
  );

  const args = process.argv.slice(2);
  const variantIdx = args.indexOf('--variant');
  const variant = variantIdx >= 0 ? args[variantIdx + 1] : undefined;
  if (variant === 'source-missing') {
    fs.rmSync(path.join(repo, 'assets', 'B2.mp4'), { force: true });
    fs.rmSync(path.join(repo, 'assets', 'C3.mp4'), { force: true });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'variant source-missing: remove B2 and C3']);
    const v4b = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['tag', '-a', 'V4b', v4b, '-m', 'V4b source-missing variant']);
  } else if (variant === 'same-path') {
    makeClip(path.join(repo, 'assets', 'C3.mp4'), '0x993355', 10);
    git(repo, ['add', 'assets/C3.mp4']);
    git(repo, ['commit', '-m', 'variant same-path: re-render C3 with different bytes']);
  }

  process.stdout.write(
    `${JSON.stringify({ projectId: PROJECT_ID, repo, vfCli: VF, releases: { V1: v1, V2: v2, V3: v3, V4: v4 }, ...(variant ? { variant } : {}) }, null, 2)}\n`,
  );
}

main();
