import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  verifyAndConsumeApprovalCredential,
  type ApprovalCredential,
} from '../src/archive/approval.js';
import { BlockedError } from '../src/errors.js';
import {
  computeSceneTimeline,
  computeTargetStarts,
  detectCrossSceneOverlaps,
} from '../src/remix/timeline.js';
import { createCandidateRecord, invalidateCandidate } from '../src/remix/candidate.js';

// simulation: true — local acceptance tests for v0.5.3 §4.A
test('v0.5.3 A8 (simulation: true): 5s scene with 0.5s+2s & 4s+2s gives tail 6s and overrun 1s', () => {
  const tl = computeSceneTimeline({
    sceneId: 'scene_1',
    sceneDurationSeconds: 5,
    segments: [
      { id: 'seg_a', sceneId: 'scene_1', startSeconds: 0.5, measuredDurationSeconds: 2, timeBase: 'relative' },
      { id: 'seg_b', sceneId: 'scene_1', startSeconds: 4, measuredDurationSeconds: 2, timeBase: 'relative' },
    ],
  });
  assert.equal(tl.tailOffsetSeconds, 6);
  assert.equal(tl.overrunSeconds, 1);
  assert.equal(tl.isOverrun, true);

  const overlaps = detectCrossSceneOverlaps({
    scenes: [
      { sceneId: 'scene_1', startSeconds: 0, durationSeconds: 5 },
      { sceneId: 'scene_2', startSeconds: 5, durationSeconds: 5 },
    ],
    segments: tl.segments,
  });
  assert.equal(overlaps.length, 1);

  const sample = computeTargetStarts([10, 10, 11.5]);
  assert.deepEqual(sample.starts, [0, 10, 20]);
  assert.equal(sample.totalSeconds, 31.5);
});

test('v0.5.3 A4/A5 (simulation: true): approval credential single-use and candidate invalidation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v053-a4a5-'));
  try {
    const credPath = path.join(dir, 'cred.json');
    const now = new Date('2026-12-20T12:00:00Z');
    const cred: ApprovalCredential = {
      format: 1,
      code: 'C1',
      issueRef: 'ISSUE-116',
      taskId: 'task-a5',
      decisionType: 'pre_tag',
      digest: 'a'.repeat(40),
      opKey: 'task-a5:pre_tag:' + 'a'.repeat(40),
      authorId: 'creator-1',
      commentId: 'cmt-a5',
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    };
    fs.writeFileSync(credPath, JSON.stringify(cred), 'utf8');

    const consumed = verifyAndConsumeApprovalCredential({
      credentialPath: credPath,
      authorizedAuthors: ['creator-1'],
      issueRef: 'ISSUE-116',
      taskId: 'task-a5',
      decisionType: 'pre_tag',
      digest: 'a'.repeat(40),
      opKey: 'task-a5:pre_tag:' + 'a'.repeat(40),
      now,
    });
    assert.ok(consumed.consumedAt);

    assert.throws(
      () =>
        verifyAndConsumeApprovalCredential({
          credentialPath: credPath,
          authorizedAuthors: ['creator-1'],
          issueRef: 'ISSUE-116',
          taskId: 'task-a5',
          decisionType: 'pre_tag',
          digest: 'a'.repeat(40),
          opKey: 'task-a5:pre_tag:' + 'a'.repeat(40),
          now,
        }),
      (err: unknown) => err instanceof BlockedError && err.reasonCode === 'APPROVAL_ALREADY_CONSUMED',
    );

    createCandidateRecord({
      repoDir: dir,
      candidateId: 'C1',
      attemptId: 'att-a5',
      planDigest: 'p'.repeat(64),
      resultId: 'res-a5',
      snapshotSha: 'a'.repeat(40),
      finalPath: 'exports/final.mp4',
      finalSha256: 'f'.repeat(64),
      changeId: 'chg-a5',
    });
    const inv = invalidateCandidate({ repoDir: dir, candidateId: 'C1', reason: 'rework requested' });
    assert.equal(inv.invalidated?.reason, 'rework requested');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
