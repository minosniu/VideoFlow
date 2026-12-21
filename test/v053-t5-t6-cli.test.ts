import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';
import type { ApprovalCredential } from '../src/archive/approval.js';
import { createCandidateRecord, invalidateCandidate } from '../src/remix/candidate.js';

function makeTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v053-t5t6-cli-'));
}

test('v0.5.3 T5 CLI: remix confirm requires --credential-file and consumes credential after success', async () => {
  const root = makeTmp();
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const planFile = path.join(root, 'plan.json');
  const credFile = path.join(root, 'cred.json');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const digest = 'd'.repeat(64);
  fs.writeFileSync(
    planFile,
    JSON.stringify({
      format: 1,
      planId: 'rmx-t5cli',
      projectId: 'proj-t5',
      baseRef: 'a'.repeat(40),
      baseSha: 'a'.repeat(40),
      generation: 1,
      selections: [],
      decisions: [],
      blockers: [],
      issues: [],
      remaps: [],
      rebuildScope: ['edit'],
      planDigest: digest,
      createdAt: new Date().toISOString(),
    }),
    'utf8',
  );
  const cred: ApprovalCredential = {
    format: 1,
    code: 'P1',
    issueRef: 'ISSUE-116',
    taskId: 'rmx-t5cli',
    decisionType: 'plan_confirm',
    digest,
    opKey: `rmx-t5cli:plan_confirm:${digest}`,
    authorId: 'creator-1',
    commentId: 'cmt-1',
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  fs.writeFileSync(credFile, JSON.stringify(cred), 'utf8');
  try {
    const env = { ...process.env, VIDEOFLOW_HOME: homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'creator-1', VF_CREDENTIAL_DIR: root };

    // Missing --credential-file
    const missing = await runCli(
      ['remix', 'confirm', '--repo', repoDir, '--plan-file', planFile, '--issue', 'ISSUE-116', '--approver', 'creator-1'],
      { env },
    );
    assert.notEqual(missing.exitCode, 0);
    assert.match(missing.stderr, /MANAGED_FLAG_REQUIRED/);

    // Valid confirm consumes credential
    const ok = await runCli(
      ['remix', 'confirm', '--repo', repoDir, '--plan-file', planFile, '--issue', 'ISSUE-116', '--approver', 'creator-1', '--credential-file', credFile],
      { env },
    );
    assert.equal(ok.exitCode, 0);

    // Reusing consumed credential fails
    const reuse = await runCli(
      ['remix', 'confirm', '--repo', repoDir, '--plan-file', planFile, '--issue', 'ISSUE-116', '--approver', 'creator-1', '--credential-file', credFile],
      { env },
    );
    assert.notEqual(reuse.exitCode, 0);
    assert.match(reuse.stderr, /APPROVAL_ALREADY_CONSUMED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v0.5.3 T6 CLI: release create enforces --candidate (NOT_FOUND, INVALIDATED, MISMATCH)', async () => {
  const root = makeTmp();
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const approvalFile = path.join(root, 'approval.json');
  const credFile = path.join(root, 'cred.json');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(approvalFile, JSON.stringify({ approvalRef: 'auth-1' }), 'utf8');
  fs.writeFileSync(credFile, JSON.stringify({ format: 1 }), 'utf8');
  const sha = 'a'.repeat(40);
  try {
    const env = { ...process.env, VIDEOFLOW_HOME: homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'creator-1', VF_CREDENTIAL_DIR: root };
    const baseArgs = [
      'release', 'create',
      '--repo', repoDir,
      '--project', 'proj-t6',
      '--release', 'auto',
      '--request', 'req-1',
      '--attempt', 'att-1',
      '--remix-result', 'res-1',
      '--approval-file', approvalFile,
      '--credential-file', credFile,
      '--at', sha,
      '--final-path', 'exports/final.mp4',
    ];

    const missing = await runCli(baseArgs, { env });
    assert.notEqual(missing.exitCode, 0);
    assert.match(missing.stderr, /MANAGED_FLAG_REQUIRED/);

    const notFound = await runCli([...baseArgs, '--candidate', 'C99'], { env });
    assert.notEqual(notFound.exitCode, 0);
    assert.match(notFound.stderr, /CANDIDATE_NOT_FOUND/);

    createCandidateRecord({
      repoDir,
      candidateId: 'C1',
      attemptId: 'att-1',
      planDigest: 'p'.repeat(64),
      resultId: 'res-OTHER',
      snapshotSha: sha,
      finalPath: 'exports/final.mp4',
      finalSha256: 'f'.repeat(64),
      changeId: 'chg-1',
    });
    const mismatch = await runCli([...baseArgs, '--candidate', 'C1'], { env });
    assert.notEqual(mismatch.exitCode, 0);
    assert.match(mismatch.stderr, /CANDIDATE_MISMATCH/);

    invalidateCandidate({ repoDir, candidateId: 'C1', reason: 'rework' });
    const invalidated = await runCli([...baseArgs, '--candidate', 'C1'], { env });
    assert.notEqual(invalidated.exitCode, 0);
    assert.match(invalidated.stderr, /CANDIDATE_INVALIDATED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v0.5.3 T6 CLI: managed release create blocks open todo[] and missing publish review', async () => {
  const root = makeTmp();
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const approvalFile = path.join(root, 'approval.json');
  const credFile = path.join(root, 'cred.json');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(approvalFile, JSON.stringify({ approvalRef: 'auth-1' }), 'utf8');
  fs.writeFileSync(credFile, JSON.stringify({ format: 1 }), 'utf8');
  const sha = 'a'.repeat(40);
  try {
    const env = { ...process.env, VIDEOFLOW_HOME: homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'creator-1', VF_CREDENTIAL_DIR: root };
    createCandidateRecord({
      repoDir,
      candidateId: 'C10',
      attemptId: 'att-10',
      planDigest: 'p'.repeat(64),
      resultId: 'res-10',
      snapshotSha: sha,
      finalPath: 'exports/final.mp4',
      finalSha256: 'f'.repeat(64),
      changeId: 'chg-open',
    });
    const baseArgs = [
      'release', 'create',
      '--repo', repoDir,
      '--project', 'proj-t6-gate',
      '--release', 'auto',
      '--request', 'req-10',
      '--attempt', 'att-10',
      '--remix-result', 'res-10',
      '--approval-file', approvalFile,
      '--credential-file', credFile,
      '--candidate', 'C10',
      '--at', sha,
      '--final-path', 'exports/final.mp4',
    ];

    // 0. Missing change record blocks with CHANGE_NOT_FOUND
    const missingChangeRes = await runCli(baseArgs, { env });
    assert.notEqual(missingChangeRes.exitCode, 0);
    assert.match(missingChangeRes.stderr, /CHANGE_NOT_FOUND/);

    // 1. Open todo[] blocks with REWORK_ORDER
    const changePath = path.join(repoDir, 'videoflow', 'changes', 'chg-open.json');
    fs.mkdirSync(path.dirname(changePath), { recursive: true });
    fs.writeFileSync(
      changePath,
      JSON.stringify({
        format: 1,
        projectId: 'proj-t6-gate',
        changeId: 'chg-open',
        attemptId: 'att-10',
        startSha: sha,
        objectScope: [],
        dependsOn: [],
        planSummary: 'open todo',
        planDigest: 'd'.repeat(64),
        taskId: 'task-10',
        todo: [{ stage: 'edit', action: 'rebuild', reason: 'still open' }],
        createdAt: new Date().toISOString(),
      }),
      'utf8',
    );
    const openTodoRes = await runCli(baseArgs, { env });
    assert.notEqual(openTodoRes.exitCode, 0);
    assert.match(openTodoRes.stderr, /REWORK_ORDER/);

    // 2. Empty todo[] but missing native publish review blocks
    fs.writeFileSync(
      changePath,
      JSON.stringify({
        format: 1,
        projectId: 'proj-t6-gate',
        changeId: 'chg-open',
        attemptId: 'att-10',
        startSha: sha,
        objectScope: [],
        dependsOn: [],
        planSummary: 'done todo',
        planDigest: 'd'.repeat(64),
        taskId: 'task-10',
        todo: [],
        createdAt: new Date().toISOString(),
      }),
      'utf8',
    );
    const noPublishRes = await runCli(baseArgs, { env });
    assert.notEqual(noPublishRes.exitCode, 0);
    assert.match(noPublishRes.stderr, /BLOCKED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v0.5.3 L4 CLI: missing VF_CREDENTIAL_DIR fails closed and checkpoint-verify consumes native_checkpoint', async () => {
  const root = makeTmp();
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const credDir = path.join(root, 'creds');
  const credFile = path.join(credDir, 'ckpt.json');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(credDir, { recursive: true });
  const sha = 'a'.repeat(40);
  fs.writeFileSync(
    credFile,
    JSON.stringify({
      format: 1,
      code: 'C1',
      issueRef: 'ISSUE-116',
      taskId: 'task-ckpt',
      decisionType: 'native_checkpoint',
      digest: sha,
      opKey: `task-ckpt:native_checkpoint:${sha}`,
      authorId: 'creator-1',
      commentId: 'cmt-ckpt',
      commentRevision: 1,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
    'utf8',
  );
  try {
    const args = [
      'remix', 'checkpoint-verify',
      '--repo', repoDir,
      '--issue', 'ISSUE-116',
      '--task', 'task-ckpt',
      '--at', sha,
      '--credential-file', credFile,
    ];
    // Missing VF_CREDENTIAL_DIR fails closed
    const missingDir = await runCli(args, {
      env: { ...process.env, VIDEOFLOW_HOME: homeDir, VF_MANAGED_MODE: '1', VF_AUTHORIZED_AUTHORS: 'creator-1' },
    });
    assert.notEqual(missingDir.exitCode, 0);
    assert.match(missingDir.stderr, /APPROVAL_CREDENTIAL_DIR_MISSING/);

    // Valid credential verifies and consumes
    const env = {
      ...process.env,
      VIDEOFLOW_HOME: homeDir,
      VF_MANAGED_MODE: '1',
      VF_AUTHORIZED_AUTHORS: 'creator-1',
      VF_CREDENTIAL_DIR: credDir,
    };
    const ok = await runCli(args, { env });
    assert.equal(ok.exitCode, 0);

    // Reusing consumed credential fails
    const reuse = await runCli(args, { env });
    assert.notEqual(reuse.exitCode, 0);
    assert.match(reuse.stderr, /APPROVAL_ALREADY_CONSUMED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
