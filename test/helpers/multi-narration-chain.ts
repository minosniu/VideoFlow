import fs from 'node:fs';
import path from 'node:path';
import {
  initReadyProject,
  makeTempProject,
  vf,
  writeBytes,
  writeCheckpoint,
} from './archive.js';
import type { ChainSnapshot } from './sky-blue-chain.js';

async function receipt(
  project: ChainSnapshot['project'],
  runId: string,
  opId: string,
  outputPath: string,
): Promise<void> {
  const file = path.join(project.root, `${runId}-${opId}.json`);
  fs.writeFileSync(
    file,
    `${JSON.stringify(
      {
        format: 1,
        projectId: project.projectId,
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
  const ended = await vf(project, [
    'receipt',
    'end',
    '--repo',
    project.repoDir,
    '--project',
    project.projectId,
    '--file',
    file,
  ]);
  if (ended.exitCode !== 0) {
    throw new Error(ended.stderr);
  }
}

async function archive(
  project: ChainSnapshot['project'],
  stage: string,
  runId: string,
  base: string,
  paths: string[],
): Promise<string> {
  const result = await vf(project, [
    'archive',
    '--repo',
    project.repoDir,
    '--project',
    project.projectId,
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
  if (result.exitCode !== 0) {
    throw new Error(`${stage} archive failed: ${result.stderr}`);
  }
  return (JSON.parse(result.stdout) as { snapshotSha: string }).snapshotSha;
}

export async function buildMultiNarrationChain(): Promise<ChainSnapshot> {
  const project = makeTempProject();
  const shas: Record<string, string> = {};
  shas.init = await initReadyProject(project);

  writeCheckpoint(project.repoDir, project.projectId, 'script');
  writeBytes(
    project.repoDir,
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
  shas.script = await archive(project, 'script', 'script-01', shas.init, [
    'artifacts/script.json',
    'checkpoint_script.json',
  ]);

  writeCheckpoint(project.repoDir, project.projectId, 'scene_plan');
  writeBytes(
    project.repoDir,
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
  shas.scene_plan = await archive(project, 'scene_plan', 'scene-plan-01', shas.script, [
    'artifacts/scene_plan.json',
    'checkpoint_scene_plan.json',
  ]);

  writeCheckpoint(project.repoDir, project.projectId, 'assets');
  writeBytes(project.repoDir, 'assets/audio/voice_01.wav', Buffer.from('voice-one'));
  writeBytes(project.repoDir, 'assets/audio/voice_02.wav', Buffer.from('voice-two'));
  writeBytes(project.repoDir, 'assets/audio/voice_03.wav', Buffer.from('voice-three'));
  writeBytes(project.repoDir, 'assets/audio/music_01.wav', Buffer.from('music-bed'));
  writeBytes(
    project.repoDir,
    'artifacts/asset_manifest.json',
    `${JSON.stringify({
      version: '1.0',
      assets: [
        {
          id: 'voice_01',
          type: 'narration',
          path: 'assets/audio/voice_01.wav',
          source_tool: 'tts',
          scene_id: 'scene_01',
          voice_performance: { source_section_id: 'sec_01' },
        },
        {
          id: 'voice_02',
          type: 'narration',
          path: 'assets/audio/voice_02.wav',
          source_tool: 'tts',
          scene_id: 'scene_02',
          voice_performance: { source_section_id: 'sec_02' },
        },
        {
          id: 'voice_03',
          type: 'narration',
          path: 'assets/audio/voice_03.wav',
          source_tool: 'tts',
          scene_id: 'scene_03',
          voice_performance: { source_section_id: 'sec_03' },
        },
        {
          id: 'music_01',
          type: 'music',
          path: 'assets/audio/music_01.wav',
          source_tool: 'library',
          scene_id: 'global',
        },
      ],
    })}\n`,
  );
  await receipt(project, 'assets-01', 'voice_01', 'assets/audio/voice_01.wav');
  await receipt(project, 'assets-01', 'voice_02', 'assets/audio/voice_02.wav');
  await receipt(project, 'assets-01', 'voice_03', 'assets/audio/voice_03.wav');
  await receipt(project, 'assets-01', 'music_01', 'assets/audio/music_01.wav');
  shas.assets = await archive(project, 'assets', 'assets-01', shas.scene_plan, [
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

  writeCheckpoint(project.repoDir, project.projectId, 'edit');
  writeBytes(
    project.repoDir,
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
  shas.edit = await archive(project, 'edit', 'edit-01', shas.assets, [
    'artifacts/edit_decisions.json',
    'checkpoint_edit.json',
  ]);

  writeCheckpoint(project.repoDir, project.projectId, 'compose');
  writeBytes(project.repoDir, 'renders/output.mp4', Buffer.from('final-bytes'));
  writeBytes(
    project.repoDir,
    'artifacts/render_report.json',
    `${JSON.stringify({
      version: '1.0',
      outputs: [{ path: 'renders/output.mp4', format: 'mp4', resolution: '1280x720', duration_seconds: 30 }],
    })}\n`,
  );
  await receipt(project, 'compose-01', 'render-01', 'renders/output.mp4');
  shas.compose = await archive(project, 'compose', 'compose-01', shas.edit, [
    'renders/output.mp4',
    'artifacts/render_report.json',
    'checkpoint_compose.json',
    'videoflow/receipts/compose-01/render-01.json',
  ]);

  writeCheckpoint(project.repoDir, project.projectId, 'publish');
  writeBytes(project.repoDir, 'exports/run-01/video/output.mp4', Buffer.from('final-bytes'));
  writeBytes(
    project.repoDir,
    'artifacts/publish_log.json',
    `${JSON.stringify({
      version: '1.0',
      entries: [{ platform: 'local', status: 'exported', timestamp: '2026-12-19T00:00:00Z', export_path: 'exports/run-01' }],
    })}\n`,
  );
  await receipt(project, 'publish-01', 'export-01', 'exports/run-01/video/output.mp4');
  shas.publish = await archive(project, 'publish', 'publish-01', shas.compose, [
    'exports/run-01/video/output.mp4',
    'artifacts/publish_log.json',
    'checkpoint_publish.json',
    'videoflow/receipts/publish-01/export-01.json',
  ]);

  return { project, shas };
}
