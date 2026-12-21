import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { git, vf, writeBytes } from './helpers/archive.js';
import { buildSkyBlueChain } from './helpers/sky-blue-chain.js';

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

describe('vf remix evidence-import', () => {
  it('imports verified inheritance and reproduction evidence, including text inputs changed in HEAD but matching inputSha', async () => {
    const { project } = await buildSkyBlueChain();
    const repoDir = project.repoDir;

    // 1. Create a V4 source commit with an inherited asset, its receipt, and stage record
    const inheritedBytes = Buffer.from('v4-b4-1-video');
    writeBytes(repoDir, 'assets/B4-1.mp4', inheritedBytes);
    git(repoDir, ['add', '--', 'assets/B4-1.mp4'], project.env);
    git(repoDir, ['commit', '-m', 'v4 asset'], project.env);
    const v4AssetBlob = git(repoDir, ['rev-parse', 'HEAD:assets/B4-1.mp4'], project.env);

    const v4AssetRaw = git(repoDir, ['show', 'HEAD:assets/B4-1.mp4'], project.env);
    const lfsOidMatch = /^oid sha256:([0-9a-f]{64})$/m.exec(v4AssetRaw);
    const lfsSizeMatch = /^size (\d+)$/m.exec(v4AssetRaw);
    const v4AssetContent =
      lfsOidMatch && lfsSizeMatch
        ? { storage: 'lfs', oid: `sha256:${lfsOidMatch[1]}`, bytes: Number(lfsSizeMatch[1]) }
        : { storage: 'git', blobId: v4AssetBlob, bytes: inheritedBytes.byteLength };
    const v4AssetSha256 = lfsOidMatch ? lfsOidMatch[1]! : sha256(inheritedBytes);

    writeBytes(
      repoDir,
      'videoflow/receipts/assets-111-v4/anim1.json',
      Buffer.from(JSON.stringify({ path: 'assets/B4-1.mp4', sha256: v4AssetSha256 })),
    );
    writeBytes(
      repoDir,
      'videoflow/stages/assets-111-v4.json',
      Buffer.from(
        JSON.stringify({
          format: 1,
          projectId: project.projectId,
          pipeline: 'animated-explainer',
          stage: 'assets',
          attemptId: 'att-v4',
          changeId: 'chg-v4',
          taskId: 'task-v4',
          archiveTaskId: 'assets-111-v4',
          runId: 'assets-111-v4',
          retryCount: 0,
          baseSha: git(repoDir, ['rev-parse', 'HEAD'], project.env),
          events: [
            {
              eventId: 'assets-111-v4:1',
              action: 'import',
              inputs: [],
              path: 'assets/B4-1.mp4',
              evidence: ['videoflow/receipts/assets-111-v4/anim1.json'],
              content: v4AssetContent,
            },
          ],
        }),
      ),
    );
    git(repoDir, ['add', '--', 'videoflow/receipts/assets-111-v4/anim1.json', 'videoflow/stages/assets-111-v4.json'], project.env);
    git(repoDir, ['commit', '-m', 'v4 receipt and stage'], project.env);
    const v4Sha = git(repoDir, ['rev-parse', 'HEAD'], project.env);

    // 2. Create a V5 commit with text input + output
    const v5TextInput = '1\n00:00:00,000 --> 00:00:01,000\nV5 subtitle\n';
    const v5Output = 'reproduced-output-bytes';
    writeBytes(repoDir, 'edit/zh.srt', Buffer.from(v5TextInput));
    writeBytes(repoDir, 'exports/publish-115-v5/video/output.mp4', Buffer.from(v5Output));
    git(repoDir, ['add', '--', 'edit/zh.srt', 'exports/publish-115-v5/video/output.mp4'], project.env);
    git(repoDir, ['commit', '-m', 'v5 state'], project.env);
    const v5Sha = git(repoDir, ['rev-parse', 'HEAD'], project.env);

    // 3. Simulate C1 commit where edit/zh.srt has changed in HEAD
    writeBytes(repoDir, 'edit/zh.srt', Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nC1 subtitle changed\n'));
    git(repoDir, ['add', '--', 'edit/zh.srt'], project.env);
    git(repoDir, ['commit', '-m', 'c1 modifies zh.srt'], project.env);
    const c1Sha = git(repoDir, ['rev-parse', 'HEAD'], project.env);

    const scriptContent = '#!/bin/sh\necho reproduce\n';
    const scriptPath = path.join(repoDir, '..', 'v5-burn.sh');
    fs.writeFileSync(scriptPath, scriptContent, 'utf8');

    const specPath = path.join(repoDir, '..', 'evidence-spec.json');
    writeJson(specPath, {
      format: 1,
      projectId: project.projectId,
      items: [
        {
          kind: 'inherit',
          path: 'assets/B4-1.mp4',
          sourceSha: v4Sha,
          sourcePath: 'assets/B4-1.mp4',
          receiptPath: 'videoflow/receipts/assets-111-v4/anim1.json',
          stagePath: 'videoflow/stages/assets-111-v4.json',
        },
        {
          kind: 'reproduction',
          path: 'exports/publish-115-v5/video/output.mp4',
          inputSha: v5Sha,
          script: { path: scriptPath, sha256: sha256(scriptContent) },
          inputs: [{ path: 'edit/zh.srt', sha256: sha256(v5TextInput) }],
          output: { path: 'exports/publish-115-v5/video/output.mp4', sha256: sha256(v5Output) },
          runId: 'test-run-1',
        },
      ],
    });

    // Wait: assets/B4-1.mp4 already has a producer in v4 stage record in HEAD,
    // so test inherit on a target path that does NOT have a producer yet:
    // we copy assets/B4-1.mp4 to assets/B4-1-copy.mp4 with no stage record at HEAD.
    writeBytes(repoDir, 'assets/B4-1-copy.mp4', inheritedBytes);
    git(repoDir, ['add', '--', 'assets/B4-1-copy.mp4'], project.env);
    git(repoDir, ['commit', '-m', 'add unrecorded B4-1-copy'], project.env);
    const beforeImportSha = git(repoDir, ['rev-parse', 'HEAD'], project.env);
    assert.notEqual(beforeImportSha, c1Sha);

    writeJson(specPath, {
      format: 1,
      projectId: project.projectId,
      items: [
        {
          kind: 'inherit',
          path: 'assets/B4-1-copy.mp4',
          sourceSha: v4Sha,
          sourcePath: 'assets/B4-1.mp4',
          receiptPath: 'videoflow/receipts/assets-111-v4/anim1.json',
          stagePath: 'videoflow/stages/assets-111-v4.json',
        },
        {
          kind: 'reproduction',
          path: 'exports/publish-115-v5/video/output.mp4',
          inputSha: v5Sha,
          script: { path: scriptPath, sha256: sha256(scriptContent) },
          inputs: [{ path: 'edit/zh.srt', sha256: sha256(v5TextInput) }],
          output: { path: 'exports/publish-115-v5/video/output.mp4', sha256: sha256(v5Output) },
          runId: 'test-run-1',
        },
      ],
    });

    const res = await vf(project, [
      'remix',
      'evidence-import',
      '--repo',
      repoDir,
      '--project',
      project.projectId,
      '--plan',
      'rmx-test-001',
      '--file',
      specPath,
      '--json',
    ]);
    assert.equal(res.exitCode, 0, res.stderr);
    const parsed = JSON.parse(res.stdout) as { status: string; committed: boolean; commitSha: string };
    assert.equal(parsed.status, 'imported');
    assert.equal(parsed.committed, true);
    assert.notEqual(parsed.commitSha, beforeImportSha);

    // Repeating the same import is an idempotent no-op (no new commit)
    const repeat = await vf(project, [
      'remix',
      'evidence-import',
      '--repo',
      repoDir,
      '--project',
      project.projectId,
      '--plan',
      'rmx-test-001',
      '--file',
      specPath,
      '--json',
    ]);
    assert.equal(repeat.exitCode, 0, repeat.stderr);
    const repeatParsed = JSON.parse(repeat.stdout) as { status: string; committed: boolean; commitSha: string };
    assert.equal(repeatParsed.status, 'unchanged');
    assert.equal(repeatParsed.committed, false);
    assert.equal(repeatParsed.commitSha, parsed.commitSha);
  });

  it('rejects mismatched inputSha, script, output, missing receipt/stage, and existing provenance without writing or committing', async () => {
    const { project } = await buildSkyBlueChain();
    const repoDir = project.repoDir;

    const v5Text = 'v5-text';
    const v5Out = 'v5-out';
    writeBytes(repoDir, 'edit/zh.srt', Buffer.from(v5Text));
    writeBytes(repoDir, 'exports/out.mp4', Buffer.from(v5Out));
    git(repoDir, ['add', '--', 'edit/zh.srt', 'exports/out.mp4'], project.env);
    git(repoDir, ['commit', '-m', 'v5'], project.env);
    const v5Sha = git(repoDir, ['rev-parse', 'HEAD'], project.env);

    const scriptContent = '#!/bin/sh\necho ok\n';
    const scriptPath = path.join(repoDir, '..', 'bad-test.sh');
    fs.writeFileSync(scriptPath, scriptContent, 'utf8');
    const specPath = path.join(repoDir, '..', 'bad-spec.json');

    const runBad = async (plan: string, item: Record<string, unknown>, expectedRegex: RegExp) => {
      writeJson(specPath, { format: 1, projectId: project.projectId, items: [item] });
      const res = await vf(project, [
        'remix',
        'evidence-import',
        '--repo',
        repoDir,
        '--project',
        project.projectId,
        '--plan',
        plan,
        '--file',
        specPath,
      ]);
      assert.notEqual(res.exitCode, 0, `expected failure for ${plan}`);
      assert.match(res.stderr, expectedRegex);
      assert.equal(git(repoDir, ['rev-parse', 'HEAD'], project.env), v5Sha);
      assert.equal(fs.existsSync(path.join(repoDir, `videoflow/stages/evidence-import-${plan}.json`)), false);
    };

    // Wrong inputSha digest
    await runBad(
      'rmx-bad-input',
      {
        kind: 'reproduction',
        path: 'exports/out.mp4',
        inputSha: v5Sha,
        script: { path: scriptPath, sha256: sha256(scriptContent) },
        inputs: [{ path: 'edit/zh.srt', sha256: '0'.repeat(64) }],
        output: { path: 'exports/out.mp4', sha256: sha256(v5Out) },
      },
      /EVIDENCE_INPUT_MISMATCH/,
    );

    // Wrong script digest
    await runBad(
      'rmx-bad-script',
      {
        kind: 'reproduction',
        path: 'exports/out.mp4',
        inputSha: v5Sha,
        script: { path: scriptPath, sha256: '0'.repeat(64) },
        inputs: [{ path: 'edit/zh.srt', sha256: sha256(v5Text) }],
        output: { path: 'exports/out.mp4', sha256: sha256(v5Out) },
      },
      /EVIDENCE_SCRIPT_MISMATCH/,
    );

    // Wrong output digest
    await runBad(
      'rmx-bad-output',
      {
        kind: 'reproduction',
        path: 'exports/out.mp4',
        inputSha: v5Sha,
        script: { path: scriptPath, sha256: sha256(scriptContent) },
        inputs: [{ path: 'edit/zh.srt', sha256: sha256(v5Text) }],
        output: { path: 'exports/out.mp4', sha256: '0'.repeat(64) },
      },
      /EVIDENCE_OUTPUT_MISMATCH/,
    );

    // Missing receipt on inherit
    await runBad(
      'rmx-bad-receipt',
      {
        kind: 'inherit',
        path: 'exports/out.mp4',
        sourceSha: v5Sha,
        sourcePath: 'exports/out.mp4',
        receiptPath: 'videoflow/receipts/does-not-exist.json',
        stagePath: 'videoflow/stages/does-not-exist.json',
      },
      /EVIDENCE_RECEIPT_MISSING/,
    );

    // Already has provenance record (renders/output.mp4 from sky-blue-chain)
    await runBad(
      'rmx-bad-overwrite',
      {
        kind: 'inherit',
        path: 'renders/output.mp4',
        sourceSha: v5Sha,
        sourcePath: 'renders/output.mp4',
        receiptPath: 'videoflow/receipts/does-not-exist.json',
        stagePath: 'videoflow/stages/does-not-exist.json',
      },
      /EVIDENCE_ALREADY_EXISTS/,
    );
  });
});
