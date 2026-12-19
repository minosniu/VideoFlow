import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  git,
  initReadyProject,
  makeTempProject,
  vf,
  writeApprovalPolicy,
  writeBytes,
  writeCheckpoint,
} from './helpers/archive.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');

function listFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(abs, out);
    else out.push(abs);
  }
  return out;
}

async function archiveProposal(
  project: ReturnType<typeof makeTempProject>,
  base: string,
  estimatedUsd: number,
  approvedBudgetUsd: number,
) {
  writeCheckpoint(project.repoDir, project.projectId, 'proposal');
  writeBytes(
    project.repoDir,
    'artifacts/proposal_packet.json',
    `${JSON.stringify({
      version: '1.0',
      concept_options: [],
      selected_concept: 'sky',
      production_plan: {},
      cost_estimate: { total_estimated_usd: estimatedUsd, line_items: [], budget_verdict: 'within_budget' },
      approval: { status: 'approved', approved_budget_usd: approvedBudgetUsd },
    })}\n`,
  );
  return vf(project, [
    'archive',
    '--repo',
    project.repoDir,
    '--project',
    project.projectId,
    '--stage',
    'proposal',
    '--task',
    'task-proposal-01',
    '--archive-task',
    'archive-proposal-01',
    '--run',
    'proposal-01',
    '--base',
    base,
    '--paths',
    'artifacts/proposal_packet.json,checkpoint_proposal.json,decision_log.json',
    '--json',
  ]);
}

describe('R3 authorization and native gates', () => {
  it('treats a generic continue as not authorized', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeApprovalPolicy(project.repoDir, project.projectId, 'continue_only');
    const blocked = await archiveProposal(project, base, 0, 0);
    assert.equal(blocked.exitCode, 28);
    assert.match(blocked.stderr, /APPROVAL_CONTINUE_ONLY/);
    assert.equal(git(project.repoDir, ['rev-parse', 'HEAD'], project.env), base);
  });

  it('blocks an insufficient budget', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    const authPath = path.join(project.repoDir, 'videoflow/authorizations/auth-001.json');
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as { budgetUsd: number };
    auth.budgetUsd = 1;
    fs.writeFileSync(authPath, `${JSON.stringify(auth, null, 2)}\n`);
    git(project.repoDir, ['add', '--', 'videoflow/authorizations/auth-001.json'], project.env);
    git(project.repoDir, ['commit', '-m', 'tighten budget'], project.env);
    const tightened = git(project.repoDir, ['rev-parse', 'HEAD'], project.env);
    const blocked = await archiveProposal(project, tightened, 5, 5);
    assert.equal(blocked.exitCode, 28);
    assert.match(blocked.stderr, /BUDGET_INSUFFICIENT/);
  });

  it('archives a sample that still needs review as awaiting_human', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'assets', 'awaiting_human', false);
    writeBytes(project.repoDir, 'artifacts/asset_manifest.json', '{"version":"1.0","assets":[]}\n');
    const archived = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'assets',
      '--task',
      'task-assets-review',
      '--archive-task',
      'archive-assets-review',
      '--run',
      'assets-review',
      '--base',
      base,
      '--paths',
      'artifacts/asset_manifest.json,checkpoint_assets.json',
      '--json',
    ]);
    assert.equal(archived.exitCode, 0, archived.stderr);
    const checkpoint = JSON.parse(
      fs.readFileSync(path.join(project.repoDir, 'checkpoint_assets.json'), 'utf8'),
    ) as { status: string };
    assert.equal(checkpoint.status, 'awaiting_human');
  });

  it('allows export-only publish archive and refuses release create', async () => {
    const project = makeTempProject();
    let base = await initReadyProject(project);
    const authPath = path.join(project.repoDir, 'videoflow/authorizations/auth-001.json');
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as { localRelease: boolean };
    auth.localRelease = false;
    fs.writeFileSync(authPath, `${JSON.stringify(auth, null, 2)}\n`);
    git(project.repoDir, ['add', '--', 'videoflow/authorizations/auth-001.json'], project.env);
    git(project.repoDir, ['commit', '-m', 'export only'], project.env);
    base = git(project.repoDir, ['rev-parse', 'HEAD'], project.env);

    writeCheckpoint(project.repoDir, project.projectId, 'compose');
    writeBytes(project.repoDir, 'renders/output.mp4', Buffer.from('final-bytes'));
    const composeReceipt = path.join(project.root, 'compose.json');
    fs.writeFileSync(
      composeReceipt,
      `${JSON.stringify({
        format: 1,
        projectId: project.projectId,
        runId: 'compose-01',
        opId: 'render-01',
        tool: 'ffmpeg',
        inputs: [],
        outputs: [{ path: 'renders/output.mp4' }],
        status: 'succeeded',
        provider: 'local-ffmpeg',
        cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
      })}\n`,
    );
    await vf(project, [
      'receipt',
      'end',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      composeReceipt,
    ]);
    const composed = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'compose',
      '--task',
      'task-compose-01',
      '--archive-task',
      'archive-compose-01',
      '--run',
      'compose-01',
      '--base',
      base,
      '--paths',
      'renders/output.mp4,checkpoint_compose.json,videoflow/receipts/compose-01/render-01.json',
      '--json',
    ]);
    assert.equal(composed.exitCode, 0, composed.stderr);
    const composeSha = (JSON.parse(composed.stdout) as { snapshotSha: string }).snapshotSha;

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
    const exportReceipt = path.join(project.root, 'export.json');
    fs.writeFileSync(
      exportReceipt,
      `${JSON.stringify({
        format: 1,
        projectId: project.projectId,
        runId: 'publish-01',
        opId: 'export-01',
        tool: 'export_bundle',
        inputs: [],
        outputs: [{ path: 'exports/run-01/video/output.mp4' }],
        status: 'succeeded',
        provider: 'local-ffmpeg',
        cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
      })}\n`,
    );
    await vf(project, [
      'receipt',
      'end',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      exportReceipt,
    ]);
    const published = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'publish',
      '--task',
      'task-publish-01',
      '--archive-task',
      'archive-publish-01',
      '--run',
      'publish-01',
      '--base',
      composeSha,
      '--paths',
      'exports/run-01/video/output.mp4,artifacts/publish_log.json,checkpoint_publish.json,videoflow/receipts/publish-01/export-01.json',
      '--json',
    ]);
    assert.equal(published.exitCode, 0, published.stderr);
    const publishSha = (JSON.parse(published.stdout) as { snapshotSha: string }).snapshotSha;

    const denied = await vf(project, [
      'release',
      'create',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--release',
      'V9',
      '--request',
      'rel-export-only',
      '--at',
      publishSha,
      '--final-path',
      'renders/output.mp4',
    ]);
    assert.equal(denied.exitCode, 28);
    assert.match(denied.stderr, /LOCAL_RELEASE_UNAUTHORIZED/);
  });

  it('refuses V1 even with --allow-v1 when the native decision is missing', async () => {
    const project = makeTempProject();
    let base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'compose');
    writeBytes(project.repoDir, 'renders/output.mp4', Buffer.from('final-bytes'));
    const receipt = path.join(project.root, 'compose.json');
    fs.writeFileSync(
      receipt,
      `${JSON.stringify({
        format: 1,
        projectId: project.projectId,
        runId: 'compose-01',
        opId: 'render-01',
        tool: 'ffmpeg',
        inputs: [],
        outputs: [{ path: 'renders/output.mp4' }],
        status: 'succeeded',
        provider: 'local-ffmpeg',
        cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
      })}\n`,
    );
    await vf(project, [
      'receipt',
      'end',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      receipt,
    ]);
    const archived = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'compose',
      '--task',
      'task-compose-01',
      '--archive-task',
      'archive-compose-01',
      '--run',
      'compose-01',
      '--base',
      base,
      '--paths',
      'renders/output.mp4,checkpoint_compose.json,videoflow/receipts/compose-01/render-01.json',
      '--json',
    ]);
    assert.equal(archived.exitCode, 0, archived.stderr);
    base = (JSON.parse(archived.stdout) as { snapshotSha: string }).snapshotSha;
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
    const exportReceipt = path.join(project.root, 'publish.json');
    fs.writeFileSync(
      exportReceipt,
      `${JSON.stringify({
        format: 1,
        projectId: project.projectId,
        runId: 'publish-01',
        opId: 'export-01',
        tool: 'export_bundle',
        inputs: [],
        outputs: [{ path: 'exports/run-01/video/output.mp4' }],
        status: 'succeeded',
        provider: 'local-ffmpeg',
        cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
      })}\n`,
    );
    await vf(project, [
      'receipt',
      'end',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      exportReceipt,
    ]);
    const published = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'publish',
      '--task',
      'task-publish-01',
      '--archive-task',
      'archive-publish-01',
      '--run',
      'publish-01',
      '--base',
      base,
      '--paths',
      'exports/run-01/video/output.mp4,artifacts/publish_log.json,checkpoint_publish.json,videoflow/receipts/publish-01/export-01.json',
      '--json',
    ]);
    assert.equal(published.exitCode, 0, published.stderr);
    const sha = (JSON.parse(published.stdout) as { snapshotSha: string }).snapshotSha;
    fs.unlinkSync(path.join(project.repoDir, 'decision_log.json'));
    const refused = await vf(project, [
      'release',
      'create',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--release',
      'V1',
      '--request',
      'rel-v1-flag-only',
      '--at',
      sha,
      '--final-path',
      'renders/output.mp4',
      '--allow-v1',
    ]);
    assert.equal(refused.exitCode, 28);
    assert.match(refused.stderr, /APPROVAL_POLICY_MISSING/);
    assert.equal(git(project.repoDir, ['tag', '-l', 'V1'], project.env), '');
  });

  it('refuses V1 with --allow-v1 when the publish gate is missing', async () => {
    const project = makeTempProject();
    const base = await initReadyProject(project);
    writeCheckpoint(project.repoDir, project.projectId, 'compose');
    writeBytes(project.repoDir, 'renders/output.mp4', Buffer.from('final-bytes'));
    const receipt = path.join(project.root, 'compose.json');
    fs.writeFileSync(
      receipt,
      `${JSON.stringify({
        format: 1,
        projectId: project.projectId,
        runId: 'compose-01',
        opId: 'render-01',
        tool: 'ffmpeg',
        inputs: [],
        outputs: [{ path: 'renders/output.mp4' }],
        status: 'succeeded',
        provider: 'local-ffmpeg',
        cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
      })}\n`,
    );
    await vf(project, [
      'receipt',
      'end',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--file',
      receipt,
    ]);
    const archived = await vf(project, [
      'archive',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--stage',
      'compose',
      '--task',
      'task-compose-01',
      '--archive-task',
      'archive-compose-01',
      '--run',
      'compose-01',
      '--base',
      base,
      '--paths',
      'renders/output.mp4,checkpoint_compose.json,videoflow/receipts/compose-01/render-01.json',
      '--json',
    ]);
    assert.equal(archived.exitCode, 0, archived.stderr);
    const sha = (JSON.parse(archived.stdout) as { snapshotSha: string }).snapshotSha;
    const refused = await vf(project, [
      'release',
      'create',
      '--repo',
      project.repoDir,
      '--project',
      project.projectId,
      '--release',
      'V1',
      '--request',
      'rel-v1-no-publish',
      '--at',
      sha,
      '--final-path',
      'renders/output.mp4',
      '--allow-v1',
    ]);
    assert.equal(refused.exitCode, 28);
    assert.match(refused.stderr, /CHECKPOINT_MISSING|CHECKPOINT_UNAPPROVED/);
    assert.equal(git(project.repoDir, ['tag', '-l', 'V1'], project.env), '');
  });

  it('does not write native checkpoint, decision, or proposal files', () => {
    const srcFiles = listFiles(path.join(REPO_ROOT, 'src')).filter((file) => file.endsWith('.ts'));
    const writeNative =
      /(?:writeFileSync|writeJsonDurable|renameSync|unlinkSync|copyFileSync)\([^;]*(?:checkpoint_|decision_log\.json|proposal_packet\.json)/;
    for (const file of srcFiles) {
      const text = fs.readFileSync(file, 'utf8');
      assert.equal(writeNative.test(text), false, file);
    }
  });
});
