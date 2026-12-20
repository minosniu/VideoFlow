import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  allocateApprovalShortCode,
  verifyAndConsumeApprovalCredential,
  type ApprovalCredential,
} from '../src/archive/approval.js';
import { BlockedError } from '../src/errors.js';

function makeTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v053-t5-'));
}

test('v0.5.3 T5: short codes P<n>/C<n> are increasing per issue and never reused', () => {
  const dir = makeTmp();
  try {
    assert.equal(allocateApprovalShortCode({ stateDir: dir, issueRef: 'ISSUE-116', prefix: 'P' }), 'P1');
    assert.equal(allocateApprovalShortCode({ stateDir: dir, issueRef: 'ISSUE-116', prefix: 'P' }), 'P2');
    assert.equal(allocateApprovalShortCode({ stateDir: dir, issueRef: 'ISSUE-116', prefix: 'C' }), 'C1');
    assert.equal(allocateApprovalShortCode({ stateDir: dir, issueRef: 'ISSUE-117', prefix: 'P' }), 'P1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.5.3 T5: verifyAndConsumeApprovalCredential enforces author, expiry, digest, and single use', () => {
  const dir = makeTmp();
  try {
    const file = path.join(dir, 'cred.json');
    const now = new Date('2026-12-20T12:00:00Z');
    const cred: ApprovalCredential = {
      format: 1,
      code: 'P1',
      issueRef: 'ISSUE-116',
      taskId: 'task-1',
      decisionType: 'plan_confirm',
      digest: 'd'.repeat(64),
      opKey: 'task-1:0:confirm:P1',
      authorId: 'creator-1',
      commentId: 'cmt-1',
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    };
    fs.writeFileSync(file, JSON.stringify(cred), 'utf8');

    // Unauthorized author rejected
    assert.throws(
      () =>
        verifyAndConsumeApprovalCredential({
          credentialPath: file,
          authorizedAuthors: ['other'],
          issueRef: 'ISSUE-116',
          taskId: 'task-1',
          decisionType: 'plan_confirm',
          digest: 'd'.repeat(64),
          opKey: 'task-1:0:confirm:P1',
          now,
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'APPROVAL_UNAUTHORIZED_AUTHOR',
    );

    // Wrong digest rejected
    assert.throws(
      () =>
        verifyAndConsumeApprovalCredential({
          credentialPath: file,
          authorizedAuthors: ['creator-1'],
          issueRef: 'ISSUE-116',
          taskId: 'task-1',
          decisionType: 'plan_confirm',
          digest: 'e'.repeat(64),
          opKey: 'task-1:0:confirm:P1',
          now,
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'APPROVAL_DIGEST_MISMATCH',
    );

    // Expired rejected
    assert.throws(
      () =>
        verifyAndConsumeApprovalCredential({
          credentialPath: file,
          authorizedAuthors: ['creator-1'],
          issueRef: 'ISSUE-116',
          taskId: 'task-1',
          decisionType: 'plan_confirm',
          digest: 'd'.repeat(64),
          opKey: 'task-1:0:confirm:P1',
          now: new Date(now.getTime() + 120_000),
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'APPROVAL_CREDENTIAL_EXPIRED',
    );

    // Valid consumption succeeds
    const consumed = verifyAndConsumeApprovalCredential({
      credentialPath: file,
      authorizedAuthors: ['creator-1'],
      issueRef: 'ISSUE-116',
      taskId: 'task-1',
      decisionType: 'plan_confirm',
      digest: 'd'.repeat(64),
      opKey: 'task-1:0:confirm:P1',
      now,
    });
    assert.ok(consumed.consumedAt);

    // Second consumption rejected
    assert.throws(
      () =>
        verifyAndConsumeApprovalCredential({
          credentialPath: file,
          authorizedAuthors: ['creator-1'],
          issueRef: 'ISSUE-116',
          taskId: 'task-1',
          decisionType: 'plan_confirm',
          digest: 'd'.repeat(64),
          opKey: 'task-1:0:confirm:P1',
          now,
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'APPROVAL_ALREADY_CONSUMED',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
