#!/usr/bin/env node
// Builds a temporary V9 fixture for the read-only acceptance script.
// This is a local simulation. It is not Multica scheduling and does not count as R18.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKDIR = path.resolve(ROOT, '..');
const LFS_DIR = path.join(WORKDIR, 'p0-0', 'tools', 'git-lfs-3.8.1');
const VF = path.join(ROOT, 'dist', 'cli.js');

function env() {
  return {
    ...process.env,
    PATH: `${LFS_DIR}${path.delimiter}${process.env.PATH ?? ''}`,
    VF_OM_REVISION: 'f8caaff1a75e4ebd231748890d311dd7bed89e41',
    VF_OM_MANIFEST_DIGEST: 'b'.repeat(64),
  };
}

function run(cmd, args, cwd, extraEnv = {}) {
  const result = spawnSync(cmd, args, {
    cwd,
    env: { ...env(), ...extraEnv },
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function vf(homeDir, args) {
  return run(process.execPath, [VF, ...args], ROOT, { VIDEOFLOW_HOME: homeDir });
}

function write(repo, rel, body) {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
}

function checkpoint(repo, projectId, stage) {
  const gated = ['proposal', 'script', 'scene_plan', 'assets', 'publish'].includes(stage);
  write(
    repo,
    `checkpoint_${stage}.json`,
    `${JSON.stringify(
      {
        version: '1.0',
        project_id: projectId,
        pipeline_type: 'animated-explainer',
        stage,
        status: 'completed',
        timestamp: '2026-12-19T00:00:00Z',
        checkpoint_policy: 'guided',
        human_approval_required: gated,
        human_approved: gated,
        artifacts: {},
      },
      null,
      2,
    )}\n`,
  );
}

function receipt(homeDir, repo, projectId, root, runId, opId, outputPath) {
  const file = path.join(root, `${runId}-${opId}.json`);
  fs.writeFileSync(
    file,
    `${JSON.stringify(
      {
        format: 1,
        projectId,
        runId,
        opId,
        tool: 'local',
        inputs: [],
        outputs: [{ path: outputPath }],
        status: 'succeeded',
        provider: 'local-ffmpeg',
        cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
      },
      null,
      2,
    )}\n`,
  );
  vf(homeDir, ['receipt', 'end', '--repo', repo, '--project', projectId, '--file', file]);
}

function archive(homeDir, repo, projectId, stage, runId, base, paths) {
  const out = vf(homeDir, [
    'archive',
    '--repo',
    repo,
    '--project',
    projectId,
    '--stage',
    stage,
    '--task',
    `task-${runId}`,
    '--archive-task',
    `archive-${runId}`,
    '--run',
    runId,
    '--base',
    base,
    '--paths',
    paths.join(','),
    '--json',
  ]);
  return JSON.parse(out).snapshotSha;
}

function makeMp4(dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  run('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=320x240:d=1',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    dest,
  ], path.dirname(dest));
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-accept-v9-'));
const homeDir = path.join(root, 'home');
const repo = path.join(root, 'project');
const projectId = 'sky-blue';
fs.mkdirSync(homeDir, { recursive: true });
fs.mkdirSync(repo, { recursive: true });

if (!fs.existsSync(VF)) {
  throw new Error('dist/cli.js is missing; run npm run build first');
}
if (spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status !== 0) {
  throw new Error('ffmpeg is required to build the temporary V9 fixture');
}
if (spawnSync('ffprobe', ['-version'], { encoding: 'utf8' }).status !== 0) {
  throw new Error('ffprobe is required to build the temporary V9 fixture');
}

const init = JSON.parse(
  vf(homeDir, ['project', 'init', '--repo', repo, '--project', projectId, '--issue', 'ISSUE-108', '--json']),
);
write(
  repo,
  'decision_log.json',
  `${JSON.stringify(
    {
      version: '1.0',
      project_id: projectId,
      decisions: [
        {
          decision_id: 'd-approval-001',
          stage: 'proposal',
          category: 'approval_policy',
          subject: 'Full-run production authorization',
          options_considered: [
            { option_id: 'preauth', label: 'Authorize the confirmed plan', score: 1, reason: 'fixture' },
            { option_id: 'continue_only', label: 'Generic continue', score: 0, reason: 'not full-run' },
          ],
          selected: 'preauth',
          reason: 'Temporary acceptance fixture',
        },
      ],
    },
    null,
    2,
  )}\n`,
);

let sha = init.attemptSha;
checkpoint(repo, projectId, 'script');
write(
  repo,
  'artifacts/script.json',
  `${JSON.stringify({
    version: '1.0',
    title: 'sky',
    sections: [
      { id: 'sec_01', text: 'one', start_seconds: 0, end_seconds: 9 },
      { id: 'sec_02', text: 'why blue', start_seconds: 9, end_seconds: 18.5 },
      { id: 'sec_03', text: 'three', start_seconds: 18.5, end_seconds: 30 },
    ],
  })}\n`,
);
sha = archive(homeDir, repo, projectId, 'script', 'script-01', sha, [
  'artifacts/script.json',
  'checkpoint_script.json',
  'decision_log.json',
]);

checkpoint(repo, projectId, 'scene_plan');
write(
  repo,
  'artifacts/scene_plan.json',
  `${JSON.stringify({
    version: '1.0',
    scenes: [
      { id: 'scene_01', type: 'animation', description: 'one', start_seconds: 0, end_seconds: 9, script_section_id: 'sec_01' },
      { id: 'scene_02', type: 'animation', description: 'two', start_seconds: 9, end_seconds: 18.5, script_section_id: 'sec_02' },
      { id: 'scene_03', type: 'animation', description: 'three', start_seconds: 18.5, end_seconds: 30, script_section_id: 'sec_03' },
    ],
  })}\n`,
);
sha = archive(homeDir, repo, projectId, 'scene_plan', 'scene-plan-01', sha, [
  'artifacts/scene_plan.json',
  'checkpoint_scene_plan.json',
]);

checkpoint(repo, projectId, 'assets');
write(repo, 'assets/audio/voice_01.wav', 'voice-one');
write(repo, 'assets/audio/voice_02.wav', 'voice-two');
write(repo, 'assets/audio/voice_03.wav', 'voice-three');
write(repo, 'assets/audio/music_01.wav', 'music-bed');
write(
  repo,
  'artifacts/asset_manifest.json',
  `${JSON.stringify({
    version: '1.0',
    assets: [
      { id: 'voice_01', type: 'narration', path: 'assets/audio/voice_01.wav', source_tool: 'tts', scene_id: 'scene_01', voice_performance: { source_section_id: 'sec_01' } },
      { id: 'voice_02', type: 'narration', path: 'assets/audio/voice_02.wav', source_tool: 'tts', scene_id: 'scene_02', voice_performance: { source_section_id: 'sec_02' } },
      { id: 'voice_03', type: 'narration', path: 'assets/audio/voice_03.wav', source_tool: 'tts', scene_id: 'scene_03', voice_performance: { source_section_id: 'sec_03' } },
      { id: 'music_01', type: 'music', path: 'assets/audio/music_01.wav', source_tool: 'library', scene_id: 'global' },
    ],
  })}\n`,
);
receipt(homeDir, repo, projectId, root, 'assets-01', 'voice_01', 'assets/audio/voice_01.wav');
receipt(homeDir, repo, projectId, root, 'assets-01', 'voice_02', 'assets/audio/voice_02.wav');
receipt(homeDir, repo, projectId, root, 'assets-01', 'voice_03', 'assets/audio/voice_03.wav');
receipt(homeDir, repo, projectId, root, 'assets-01', 'music_01', 'assets/audio/music_01.wav');
sha = archive(homeDir, repo, projectId, 'assets', 'assets-01', sha, [
  'assets/audio/voice_01.wav',
  'assets/audio/voice_02.wav',
  'assets/audio/voice_03.wav',
  'assets/audio/music_01.wav',
  'artifacts/asset_manifest.json',
  'checkpoint_assets.json',
  'videoflow/receipts/assets-01/voice_01.json',
  'videoflow/receipts/assets-01/voice_02.json',
  'videoflow/receipts/assets-01/voice_03.json',
  'videoflow/receipts/assets-01/music_01.json',
]);

checkpoint(repo, projectId, 'edit');
write(
  repo,
  'artifacts/edit_decisions.json',
  `${JSON.stringify({
    version: '1.0',
    cuts: [
      { id: 'cut_01', source: 'voice_01', in_seconds: 0, out_seconds: 9 },
      { id: 'cut_02', source: 'voice_02', in_seconds: 0, out_seconds: 9.5 },
      { id: 'cut_03', source: 'voice_03', in_seconds: 0, out_seconds: 11.5 },
    ],
    audio: {
      narration: {
        segments: [
          { asset_id: 'voice_01', start_seconds: 0, end_seconds: 9 },
          { asset_id: 'voice_02', start_seconds: 9, end_seconds: 18.5 },
          { asset_id: 'voice_03', start_seconds: 18.5, end_seconds: 30 },
        ],
      },
      music: { asset_id: 'music_01' },
    },
  })}\n`,
);
sha = archive(homeDir, repo, projectId, 'edit', 'edit-01', sha, [
  'artifacts/edit_decisions.json',
  'checkpoint_edit.json',
]);

checkpoint(repo, projectId, 'compose');
makeMp4(path.join(repo, 'renders/output.mp4'));
write(
  repo,
  'artifacts/render_report.json',
  `${JSON.stringify({
    version: '1.0',
    outputs: [{ path: 'renders/output.mp4', format: 'mp4', resolution: '320x240', duration_seconds: 1 }],
  })}\n`,
);
receipt(homeDir, repo, projectId, root, 'compose-01', 'render-01', 'renders/output.mp4');
sha = archive(homeDir, repo, projectId, 'compose', 'compose-01', sha, [
  'renders/output.mp4',
  'artifacts/render_report.json',
  'checkpoint_compose.json',
  'videoflow/receipts/compose-01/render-01.json',
]);

checkpoint(repo, projectId, 'publish');
fs.mkdirSync(path.join(repo, 'exports/run-01/video'), { recursive: true });
fs.copyFileSync(path.join(repo, 'renders/output.mp4'), path.join(repo, 'exports/run-01/video/output.mp4'));
write(
  repo,
  'artifacts/publish_log.json',
  `${JSON.stringify({
    version: '1.0',
    entries: [{ platform: 'local', status: 'exported', timestamp: '2026-12-19T00:00:00Z', export_path: 'exports/run-01' }],
  })}\n`,
);
receipt(homeDir, repo, projectId, root, 'publish-01', 'export-01', 'exports/run-01/video/output.mp4');
sha = archive(homeDir, repo, projectId, 'publish', 'publish-01', sha, [
  'exports/run-01/video/output.mp4',
  'artifacts/publish_log.json',
  'checkpoint_publish.json',
  'videoflow/receipts/publish-01/export-01.json',
]);

vf(homeDir, [
  'release',
  'create',
  '--repo',
  repo,
  '--project',
  projectId,
  '--release',
  'V9',
  '--request',
  'rel-accept-v9',
  '--at',
  sha,
  '--final-path',
  'renders/output.mp4',
  '--json',
]);

process.stdout.write(`${JSON.stringify({ root, repo, homeDir, releaseId: 'V9', snapshotSha: sha }, null, 2)}\n`);
