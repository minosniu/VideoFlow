import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { linkApprovalCode } from '../src/archive/approval.js';
import { verifyDirectApproval } from '../src/archive/approval-source.js';
import { resolveApprovalMode } from '../src/config.js';

function makeStubCli(dir: string, scriptBody: string): string {
  const cli = path.join(dir, 'multica-stub.sh');
  fs.writeFileSync(cli, `#!/usr/bin/env bash\n${scriptBody}\n`, { mode: 0o755 });
  return cli;
}

test('resolveApprovalMode defaults to issuer and env cannot loosen issuer to direct', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-mode-'));
  try {
    assert.equal(resolveApprovalMode(home, {}), 'issuer');
    assert.equal(resolveApprovalMode(home, { VF_APPROVAL_MODE: 'direct' }), 'issuer');

    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ approval: { mode: 'direct' } }),
      'utf8',
    );
    assert.equal(resolveApprovalMode(home, {}), 'direct');
    assert.equal(resolveApprovalMode(home, { VF_APPROVAL_MODE: 'issuer' }), 'issuer');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('verifyDirectApproval passes with --full and accepts approvals older than 600s', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-direct-'));
  try {
    const linkedAt = new Date(Date.now() - 3600_000);
    linkApprovalCode({
      stateDir: dir,
      issueRef: 'ISSUE-118',
      code: 'C2',
      taskId: 'task-1',
      digest: 'sha-cand-2',
      now: linkedAt,
    });
    const argsLog = path.join(dir, 'args.txt');
    const oldCommentTime = new Date(Date.now() - 1800_000).toISOString();
    const commentsFile = path.join(dir, 'comments.json');
    fs.writeFileSync(
      commentsFile,
      JSON.stringify([
        {
          id: 'cmt-c2',
          author_id: 'member-1',
          author_type: 'member',
          content: '@Mika 批准C2',
          revision: 1,
          created_at: oldCommentTime,
        },
      ]),
      'utf8',
    );
    const cli = makeStubCli(dir, `echo "$@" > "${argsLog}"\ncat "${commentsFile}"`);

    const cred = verifyDirectApproval({
      homeDir: dir,
      issueRef: 'ISSUE-118',
      taskId: 'task-1',
      code: 'C2',
      decisionType: 'native_checkpoint',
      digest: 'sha-cand-2',
      authorizedAuthors: ['member-1'],
      env: { MULTICA_CLI_PATH: cli },
    });
    assert.equal(cred.commentId, 'cmt-c2');
    assert.equal(cred.opKey, 'task-1:native_checkpoint:sha-cand-2');
    const invokedArgs = fs.readFileSync(argsLog, 'utf8');
    assert.match(invokedArgs, /--full/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyDirectApproval ignores agent repeat of approval comment after member approval', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-shadow-'));
  try {
    linkApprovalCode({
      stateDir: dir,
      issueRef: 'ISSUE-118',
      code: 'C3',
      taskId: 'task-1',
      digest: 'sha-cand-3',
    });
    const commentsFile = path.join(dir, 'comments.json');
    fs.writeFileSync(
      commentsFile,
      JSON.stringify([
        {
          id: 'cmt-member',
          author_id: 'member-1',
          author_type: 'member',
          content: '批准 C3',
          revision: 1,
          created_at: new Date().toISOString(),
        },
        {
          id: 'cmt-agent-echo',
          author_id: 'agent-1',
          author_type: 'agent',
          content: '批准 C3',
          revision: 1,
          created_at: new Date().toISOString(),
        },
      ]),
      'utf8',
    );
    const cli = makeStubCli(dir, `cat "${commentsFile}"`);
    const cred = verifyDirectApproval({
      homeDir: dir,
      issueRef: 'ISSUE-118',
      taskId: 'task-1',
      code: 'C3',
      decisionType: 'native_checkpoint',
      digest: 'sha-cand-3',
      authorizedAuthors: ['member-1'],
      env: { MULTICA_CLI_PATH: cli },
    });
    assert.equal(cred.commentId, 'cmt-member');
    assert.equal(cred.authorId, 'member-1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyDirectApproval fails closed on bad JSON or missing CLI', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-direct-err-'));
  try {
    linkApprovalCode({
      stateDir: dir,
      issueRef: 'ISSUE-118',
      code: 'C1',
      taskId: 'task-1',
      digest: 'sha-1',
    });
    const badCli = makeStubCli(dir, 'echo "not-json"');
    assert.throws(
      () =>
        verifyDirectApproval({
          homeDir: dir,
          issueRef: 'ISSUE-118',
          taskId: 'task-1',
          code: 'C1',
          decisionType: 'pre_tag',
          digest: 'sha-1',
          authorizedAuthors: ['member-1'],
          env: { MULTICA_CLI_PATH: badCli },
        }),
      /APPROVAL_SOURCE_INVALID_JSON/,
    );
    assert.throws(
      () =>
        verifyDirectApproval({
          homeDir: dir,
          issueRef: 'ISSUE-118',
          taskId: 'task-1',
          code: 'C1',
          decisionType: 'pre_tag',
          digest: 'sha-1',
          authorizedAuthors: ['member-1'],
          env: { MULTICA_CLI_PATH: path.join(dir, 'does-not-exist') },
        }),
      /APPROVAL_SOURCE_UNAVAILABLE/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
