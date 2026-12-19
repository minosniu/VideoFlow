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

export async function buildEightStageProject(): Promise<ChainSnapshot> {
  const project = makeTempProject();
  const shas: Record<string, string> = {};
  shas.init = await initReadyProject(project);

  writeCheckpoint(project.repoDir, project.projectId, 'research');
  writeBytes(project.repoDir, 'artifacts/research_brief.json', '{"version":"1.0","topic":"sky"}\n');
  shas.research = await archive(project, 'research', 'research-01', shas.init, [
    'artifacts/research_brief.json',
    'checkpoint_research.json',
  ]);

  writeCheckpoint(project.repoDir, project.projectId, 'proposal');
  writeBytes(
    project.repoDir,
    'artifacts/proposal_packet.json',
    `${JSON.stringify({
      version: '1.0',
      concept_options: [],
      selected_concept: 'sky',
      production_plan: { render_runtime: 'ffmpeg' },
      cost_estimate: { total_estimated_usd: 0, line_items: [], budget_verdict: 'within_budget' },
      approval: { status: 'approved', approved_budget_usd: 0 },
    })}\n`,
  );
  shas.proposal = await archive(project, 'proposal', 'proposal-01', shas.research, [
    'artifacts/proposal_packet.json',
    'checkpoint_proposal.json',
    'decision_log.json',
  ]);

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
  shas.script = await archive(project, 'script', 'script-01', shas.proposal, [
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
  writeBytes(project.repoDir, 'assets/audio/voice_02.wav', Buffer.from('voice-two'));
  writeBytes(project.repoDir, 'assets/images/scene_02.png', Buffer.from('scene-two'));
  writeBytes(
    project.repoDir,
    'artifacts/asset_manifest.json',
    `${JSON.stringify({
      version: '1.0',
      assets: [
        {
          id: 'voice_02',
          type: 'narration',
          path: 'assets/audio/voice_02.wav',
          source_tool: 'tts',
          scene_id: 'scene_02',
          voice_performance: { source_section_id: 'sec_02' },
        },
        {
          id: 'still_02',
          type: 'image',
          path: 'assets/images/scene_02.png',
          source_tool: 'generate',
          scene_id: 'scene_02',
        },
      ],
    })}\n`,
  );
  await receipt(project, 'assets-01', 'voice_02', 'assets/audio/voice_02.wav');
  await receipt(project, 'assets-01', 'still_02', 'assets/images/scene_02.png');
  shas.assets = await archive(project, 'assets', 'assets-01', shas.scene_plan, [
    'assets/audio/voice_02.wav',
    'assets/images/scene_02.png',
    'artifacts/asset_manifest.json',
    'checkpoint_assets.json',
    'videoflow/receipts/assets-01/voice_02.json',
    'videoflow/receipts/assets-01/still_02.json',
  ]);

  writeCheckpoint(project.repoDir, project.projectId, 'edit');
  writeBytes(
    project.repoDir,
    'artifacts/edit_decisions.json',
    `${JSON.stringify({
      version: '1.0',
      cuts: [{ id: 'cut_02', source: 'still_02', in_seconds: 0, out_seconds: 9.5 }],
      audio: { narration: { segments: [{ asset_id: 'voice_02', start_seconds: 9, end_seconds: 18.5 }] } },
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
