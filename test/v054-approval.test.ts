import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  allocateApprovalShortCode,
  approvalOpKey,
  claimApprovalComment,
  finalizeApprovalLedgerEntry,
  linkApprovalCode,
  matchApprovalComment,
  readApprovalCodeLink,
  reserveApprovalLedgerEntry,
  type ApprovalCredential,
} from '../src/archive/approval.js';

test('matchApprovalComment accepts valid approvals and rejects false positives', () => {
  assert.equal(matchApprovalComment('批准P1', 'P1'), true);
  assert.equal(matchApprovalComment('批准 P1', 'P1'), true);
  assert.equal(matchApprovalComment('@Mika 批准 C2', 'C2'), true);
  assert.equal(matchApprovalComment('@VF Archivist 批准P1', 'P1'), true);
  assert.equal(matchApprovalComment('[@VF Archivist](mention://agent/123) 批准P1', 'P1'), true);
  assert.equal(matchApprovalComment('[@Mika](mention://agent/123)&nbsp;批准&nbsp;C1', 'C1'), true);

  assert.equal(matchApprovalComment('不通过 C1', 'C1'), false);
  assert.equal(matchApprovalComment('批准 C2，C1 再改改', 'C1'), false);
  assert.equal(matchApprovalComment('可以批准 C1 吗？', 'C1'), false);
  assert.equal(matchApprovalComment('批准 C12', 'C1'), false);
  assert.equal(matchApprovalComment('@Mika 不要 批准 C1', 'C1'), false);
  assert.equal(matchApprovalComment('@Mika do not 批准 C1', 'C1'), false);
  assert.equal(matchApprovalComment('@Mika 先别 批准C1', 'C1'), false);
  assert.equal(matchApprovalComment('', 'C1'), false);
});

test('approvalOpKey formats consistently', () => {
  assert.equal(
    approvalOpKey('task-1', 'native_checkpoint', 'abc123'),
    'task-1:native_checkpoint:abc123',
  );
});

test('code links are immutable and cannot be rebound to another digest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-links-'));
  try {
    const code = allocateApprovalShortCode({
      stateDir: dir,
      issueRef: 'ISSUE-118',
      prefix: 'C',
      taskId: 'task-1',
      digest: 'sha-aaa',
    });
    assert.equal(code, 'C1');
    const link = readApprovalCodeLink({ stateDir: dir, issueRef: 'ISSUE-118', code });
    assert.ok(link);
    assert.equal(link.digest, 'sha-aaa');

    // Idempotent for same digest/task
    const same = linkApprovalCode({
      stateDir: dir,
      issueRef: 'ISSUE-118',
      code,
      taskId: 'task-1',
      digest: 'sha-aaa',
    });
    assert.equal(same.digest, 'sha-aaa');

    // Rejected for different digest
    assert.throws(
      () =>
        linkApprovalCode({
          stateDir: dir,
          issueRef: 'ISSUE-118',
          code,
          taskId: 'task-1',
          digest: 'sha-bbb',
        }),
      /APPROVAL_CODE_ALREADY_LINKED/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('comment claims block reusing one comment for a second digest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-claims-'));
  try {
    claimApprovalComment({
      ledgerDir: dir,
      commentId: 'cmt-1',
      issueRef: 'ISSUE-118',
      taskId: 'task-1',
      code: 'C1',
      digest: 'sha-111',
    });
    // Same object is idempotent
    claimApprovalComment({
      ledgerDir: dir,
      commentId: 'cmt-1',
      issueRef: 'ISSUE-118',
      taskId: 'task-1',
      code: 'C1',
      digest: 'sha-111',
    });
    // Different digest fails closed
    assert.throws(
      () =>
        claimApprovalComment({
          ledgerDir: dir,
          commentId: 'cmt-1',
          issueRef: 'ISSUE-118',
          taskId: 'task-1',
          code: 'C1',
          digest: 'sha-222',
        }),
      /APPROVAL_COMMENT_REUSED/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reserve/finalize ledger enforces single winner and treats legacy entries as consumed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-ledger-'));
  try {
    const cred: ApprovalCredential = {
      format: 1,
      code: 'C1',
      issueRef: 'ISSUE-118',
      taskId: 'task-1',
      decisionType: 'pre_tag',
      digest: 'sha-111',
      opKey: approvalOpKey('task-1', 'pre_tag', 'sha-111'),
      authorId: 'member-1',
      commentId: 'cmt-1',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    const r1 = reserveApprovalLedgerEntry({ ledgerDir: dir, credential: cred, requestId: 'req-a' });
    assert.equal(r1.state, 'reserved');

    // Same requestId resumes
    const rSame = reserveApprovalLedgerEntry({ ledgerDir: dir, credential: cred, requestId: 'req-a' });
    assert.equal(rSame.state, 'reserved');

    // Different requestId conflicts
    assert.throws(
      () => reserveApprovalLedgerEntry({ ledgerDir: dir, credential: cred, requestId: 'req-b' }),
      /APPROVAL_RESERVATION_CONFLICT/,
    );

    // Finalize consumes it
    const consumed = finalizeApprovalLedgerEntry({ ledgerDir: dir, opKey: cred.opKey });
    assert.equal(consumed.state, 'consumed');
    assert.ok(consumed.consumedAt);

    // Cannot reserve after consumed
    assert.throws(
      () => reserveApprovalLedgerEntry({ ledgerDir: dir, credential: cred, requestId: 'req-a' }),
      /APPROVAL_ALREADY_CONSUMED/,
    );

    // Legacy entry without state counts as consumed
    const legacyOpKey = approvalOpKey('task-legacy', 'pre_tag', 'sha-old');
    const legacyFile = path.join(dir, 'consumed-credentials', `${legacyOpKey.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
    fs.writeFileSync(
      legacyFile,
      JSON.stringify({ ...cred, opKey: legacyOpKey, taskId: 'task-legacy', digest: 'sha-old', consumedAt: new Date().toISOString() }),
      'utf8',
    );
    assert.throws(
      () =>
        reserveApprovalLedgerEntry({
          ledgerDir: dir,
          credential: { ...cred, opKey: legacyOpKey, taskId: 'task-legacy', digest: 'sha-old' },
          requestId: 'req-legacy',
        }),
      /APPROVAL_ALREADY_CONSUMED/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
