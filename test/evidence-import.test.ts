import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { acquireWriteLock, releaseWriteLock } from '../src/state/lock.js';
import { git, vf, writeBytes } from './helpers/archive.js';
import { buildSkyBlueChain } from './helpers/sky-blue-chain.js';

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

const VALID_META = {
  runId: 'test-run-1',
  toolVersions: { ffmpeg: '9.0.1' },
  reproducedBy: 'coder-test',
  reproducedAt: '2026-12-21T06:00:00Z',
};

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
      Buffer.from(JSON.stringify({ outputs: [{ path: 'assets/B4-1.mp4', sha256: v4AssetSha256 }] })),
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

    const scriptContent = '#!/bin/sh\necho reproduce\n';
    const scriptPath = path.join(repoDir, '..', 'v5-burn.sh');
    fs.writeFileSync(scriptPath, scriptContent, 'utf8');

    writeBytes(repoDir, 'assets/B4-1-copy.mp4', inheritedBytes);
    git(repoDir, ['add', '--', 'assets/B4-1-copy.mp4'], project.env);
    git(repoDir, ['commit', '-m', 'add unrecorded B4-1-copy'], project.env);
    const beforeImportSha = git(repoDir, ['rev-parse', 'HEAD'], project.env);

    const specPath = path.join(repoDir, '..', 'evidence-spec.json');
    const validSpec = {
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
          ...VALID_META,
        },
      ],
    };
    writeJson(specPath, validSpec);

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

    // Repeating the same valid import returns unchanged (no new commit)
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

    // Item 2: Repeating with an invalid/tampered digest MUST still validate and fail
    const badRepeatSpec = {
      ...validSpec,
      items: [
        validSpec.items[0]!,
        { ...validSpec.items[1]!, script: { path: scriptPath, sha256: '0'.repeat(64) } },
      ],
    };
    writeJson(specPath, badRepeatSpec);
    const badRepeat = await vf(project, [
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
    ]);
    assert.notEqual(badRepeat.exitCode, 0);
    assert.match(badRepeat.stderr, /EVIDENCE_SCRIPT_MISMATCH/);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD'], project.env), parsed.commitSha);

    // Partial repeat (same planId with only the first item) MUST fail and leave HEAD unchanged
    writeJson(specPath, { ...validSpec, items: [validSpec.items[0]!] });
    const partialRepeat = await vf(project, [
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
    ]);
    assert.notEqual(partialRepeat.exitCode, 0);
    assert.match(partialRepeat.stderr, /EVIDENCE_ALREADY_EXISTS/);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD'], project.env), parsed.commitSha);

    // Changed metadata (runId) repeat MUST fail and leave HEAD unchanged
    writeJson(specPath, {
      ...validSpec,
      items: [validSpec.items[0]!, { ...validSpec.items[1]!, runId: 'different-run-id' }],
    });
    const metaRepeat = await vf(project, [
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
    ]);
    assert.notEqual(metaRepeat.exitCode, 0);
    assert.match(metaRepeat.stderr, /EVIDENCE_ALREADY_EXISTS/);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD'], project.env), parsed.commitSha);

    // Changed script (self-consistent digest, different content) repeat MUST fail and leave HEAD unchanged
    const altScriptContent = '#!/bin/sh\necho different-script\n';
    const altScriptPath = path.join(repoDir, '..', 'v5-burn-alt.sh');
    fs.writeFileSync(altScriptPath, altScriptContent, 'utf8');
    writeJson(specPath, {
      ...validSpec,
      items: [
        validSpec.items[0]!,
        { ...validSpec.items[1]!, script: { path: altScriptPath, sha256: sha256(altScriptContent) } },
      ],
    });
    const scriptRepeat = await vf(project, [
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
    ]);
    assert.notEqual(scriptRepeat.exitCode, 0);
    assert.match(scriptRepeat.stderr, /EVIDENCE_ALREADY_EXISTS/);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD'], project.env), parsed.commitSha);
  });

  it('rejects all invalid cases without writing or committing', async () => {
    const { project } = await buildSkyBlueChain();
    const repoDir = project.repoDir;

    const v5Text = 'v5-text';
    const v5Out = 'v5-out';
    writeBytes(repoDir, 'edit/zh.srt', Buffer.from(v5Text));
    writeBytes(repoDir, 'exports/out.mp4', Buffer.from(v5Out));
    git(repoDir, ['add', '--', 'edit/zh.srt', 'exports/out.mp4'], project.env);
    git(repoDir, ['commit', '-m', 'v5'], project.env);
    const v5OutBlob = git(repoDir, ['rev-parse', 'HEAD:exports/out.mp4'], project.env);
    const v5OutRaw = git(repoDir, ['show', 'HEAD:exports/out.mp4'], project.env);
    const lfsOidMatch = /^oid sha256:([0-9a-f]{64})$/m.exec(v5OutRaw);
    const lfsSizeMatch = /^size (\d+)$/m.exec(v5OutRaw);
    const v5OutSha = lfsOidMatch ? lfsOidMatch[1]! : sha256(v5Out);
    const v5OutContent =
      lfsOidMatch && lfsSizeMatch
        ? { storage: 'lfs', oid: `sha256:${lfsOidMatch[1]}`, bytes: Number(lfsSizeMatch[1]) }
        : { storage: 'git', blobId: v5OutBlob, bytes: Buffer.byteLength(v5Out) };

    // Add a receipt with matching path but WRONG digest (Item 5)
    writeBytes(
      repoDir,
      'videoflow/receipts/bad-digest.json',
      Buffer.from(JSON.stringify({ outputs: [{ path: 'exports/out.mp4', sha256: '0'.repeat(64) }] })),
    );
    // Add a valid receipt + mismatched stage record on a separate path so exports/out.mp4 stays unrecorded
    writeBytes(repoDir, 'exports/bad-stage-src.mp4', Buffer.from(v5Out));
    writeBytes(
      repoDir,
      'videoflow/receipts/good.json',
      Buffer.from(JSON.stringify({ outputs: [{ path: 'exports/bad-stage-src.mp4', sha256: v5OutSha }] })),
    );
    writeBytes(
      repoDir,
      'videoflow/stages/bad-stage.json',
      Buffer.from(
        JSON.stringify({
          format: 1,
          projectId: project.projectId,
          pipeline: 'animated-explainer',
          stage: 'assets',
          attemptId: 'att-bad',
          changeId: 'chg-bad',
          taskId: 'task-bad',
          archiveTaskId: 'bad-stage',
          runId: 'bad-stage',
          retryCount: 0,
          baseSha: git(repoDir, ['rev-parse', 'HEAD'], project.env),
          events: [
            {
              eventId: 'bad-stage:1',
              action: 'import',
              inputs: [],
              path: 'exports/bad-stage-src.mp4',
              evidence: ['videoflow/receipts/good.json'],
              content:
                v5OutContent.storage === 'lfs'
                  ? { storage: 'lfs', oid: `sha256:${'0'.repeat(64)}`, bytes: v5OutContent.bytes }
                  : { storage: 'git', blobId: '0'.repeat(40), bytes: v5OutContent.bytes },
            },
          ],
        }),
      ),
    );
    git(
      repoDir,
      ['add', '--', 'exports/bad-stage-src.mp4', 'videoflow/receipts/bad-digest.json', 'videoflow/receipts/good.json', 'videoflow/stages/bad-stage.json'],
      project.env,
    );
    git(repoDir, ['commit', '-m', 'add test receipts and bad stage'], project.env);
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
      if (/^[A-Za-z0-9._-]+$/.test(plan)) {
        assert.equal(fs.existsSync(path.join(repoDir, `videoflow/stages/evidence-import-${plan}.json`)), false);
      }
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
        output: { path: 'exports/out.mp4', sha256: v5OutSha },
        ...VALID_META,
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
        output: { path: 'exports/out.mp4', sha256: v5OutSha },
        ...VALID_META,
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
        ...VALID_META,
      },
      /EVIDENCE_OUTPUT_MISMATCH/,
    );

    // Item 5: Receipt with matching path but wrong digest MUST fail
    await runBad(
      'rmx-bad-receipt-digest',
      {
        kind: 'inherit',
        path: 'exports/out.mp4',
        sourceSha: v5Sha,
        sourcePath: 'exports/out.mp4',
        receiptPath: 'videoflow/receipts/bad-digest.json',
        stagePath: 'videoflow/stages/bad-stage.json',
      },
      /EVIDENCE_RECEIPT_MISMATCH/,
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

    // Missing V4 stage record
    await runBad(
      'rmx-missing-stage',
      {
        kind: 'inherit',
        path: 'exports/out.mp4',
        sourceSha: v5Sha,
        sourcePath: 'exports/bad-stage-src.mp4',
        receiptPath: 'videoflow/receipts/good.json',
        stagePath: 'videoflow/stages/does-not-exist.json',
      },
      /EVIDENCE_STAGE_MISSING/,
    );

    // Mismatched V4 stage record digest
    await runBad(
      'rmx-mismatch-stage',
      {
        kind: 'inherit',
        path: 'exports/out.mp4',
        sourceSha: v5Sha,
        sourcePath: 'exports/bad-stage-src.mp4',
        receiptPath: 'videoflow/receipts/good.json',
        stagePath: 'videoflow/stages/bad-stage.json',
      },
      /EVIDENCE_STAGE_MISMATCH/,
    );

    // Already has provenance record (renders/output.mp4 from sky-blue-chain)
    await runBad(
      'rmx-bad-overwrite',
      {
        kind: 'inherit',
        path: 'renders/output.mp4',
        sourceSha: v5Sha,
        sourcePath: 'renders/output.mp4',
        receiptPath: 'videoflow/receipts/good.json',
        stagePath: 'videoflow/stages/bad-stage.json',
      },
      /EVIDENCE_ALREADY_EXISTS/,
    );

    // Item 6: Path-traversal planId must fail before writing anything
    await runBad(
      'x/../../../escaped',
      {
        kind: 'reproduction',
        path: 'exports/out.mp4',
        inputSha: v5Sha,
        script: { path: scriptPath, sha256: sha256(scriptContent) },
        inputs: [{ path: 'edit/zh.srt', sha256: sha256(v5Text) }],
        output: { path: 'exports/out.mp4', sha256: v5OutSha },
        ...VALID_META,
      },
      /Invalid planId/,
    );

    // Item 3: Fails while another live process holds the project write lock
    const lock = acquireWriteLock(project.homeDir, project.projectId, 'other-owner');
    try {
      await runBad(
        'rmx-locked',
        {
          kind: 'reproduction',
          path: 'exports/out.mp4',
          inputSha: v5Sha,
          script: { path: scriptPath, sha256: sha256(scriptContent) },
          inputs: [{ path: 'edit/zh.srt', sha256: sha256(v5Text) }],
          output: { path: 'exports/out.mp4', sha256: v5OutSha },
          ...VALID_META,
        },
        /LOCKED/,
      );
    } finally {
      releaseWriteLock(project.homeDir, project.projectId, lock.token);
    }

    // Item 4: Refuses non-empty git staging area (index)
    writeBytes(repoDir, 'unrelated-staged.txt', Buffer.from('staged'));
    git(repoDir, ['add', '--', 'unrelated-staged.txt'], project.env);
    try {
      await runBad(
        'rmx-dirty-index',
        {
          kind: 'reproduction',
          path: 'exports/out.mp4',
          inputSha: v5Sha,
          script: { path: scriptPath, sha256: sha256(scriptContent) },
          inputs: [{ path: 'edit/zh.srt', sha256: sha256(v5Text) }],
          output: { path: 'exports/out.mp4', sha256: v5OutSha },
          ...VALID_META,
        },
        /EVIDENCE_DIRTY_INDEX/,
      );
    } finally {
      git(repoDir, ['reset', '-q', '--', 'unrelated-staged.txt'], project.env);
      fs.unlinkSync(path.join(repoDir, 'unrelated-staged.txt'));
    }

    // Item 1: Commit failure rolls back staged and written files
    const hookPath = path.join(repoDir, '.git/hooks/pre-commit');
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    fs.writeFileSync(hookPath, '#!/bin/sh\necho "hook failed" >&2\nexit 1\n', { mode: 0o755 });
    try {
      await runBad(
        'rmx-commit-fail',
        {
          kind: 'reproduction',
          path: 'exports/out.mp4',
          inputSha: v5Sha,
          script: { path: scriptPath, sha256: sha256(scriptContent) },
          inputs: [{ path: 'edit/zh.srt', sha256: sha256(v5Text) }],
          output: { path: 'exports/out.mp4', sha256: v5OutSha },
          ...VALID_META,
        },
        /hook failed|git commit/i,
      );
      assert.equal(fs.existsSync(path.join(repoDir, 'videoflow/evidence/rmx-commit-fail')), false);
      assert.equal(git(repoDir, ['diff', '--cached', '--name-only'], project.env).trim(), '');
    } finally {
      fs.unlinkSync(hookPath);
    }
  });
});
