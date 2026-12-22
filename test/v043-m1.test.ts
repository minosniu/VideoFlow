import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archiveStage } from '../src/archive/archive.js';
import { beginChange } from '../src/archive/change.js';
import { assertReworkGate } from '../src/archive/rework.js';
import { BlockedError, ConflictError } from '../src/errors.js';
import { commitSnapshot, createAnnotatedTag, forEachRef, headSha, prepareRepo, readTagObject, resolveTagOid, stagePaths } from '../src/git/repo.js';

function readTag(repoDir: string, tag: string) {
  const oid = resolveTagOid(repoDir, tag);
  return oid ? readTagObject(repoDir, oid, tag) : null;
}
import { sha256File } from '../src/git/index.js';
import { createRelease } from '../src/release/release.js';
import { restoreRelease } from '../src/release/restore.js';
import { diffSnapshots } from '../src/relations/diff.js';
import { listReleases, traceSceneHistory } from '../src/relations/history.js';
import { writeReleaseRequest } from '../src/state/store.js';
import { startAttempt } from '../src/workspaces/attempt.js';
import { buildSkyBlueChain } from './helpers/sky-blue-chain.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('AC-T3 and M1: release auto-number, idempotency, conflict, stale approval, pending retry, and V9->attempt->different SHA', async () => {
  const { project, shas } = await buildSkyBlueChain();
  const composeSha = shas.publish ?? shas.compose ?? headSha(project.repoDir);
  const finalRel = 'exports/run-01/video/output.mp4';
  const finalAbs = path.join(project.repoDir, finalRel);
  const finalDigest = sha256File(finalAbs).oid;

  const r1 = createRelease({
    repoDir: project.repoDir,
    homeDir: project.homeDir,
    projectId: project.projectId,
    releaseId: 'V9',
    requestId: 'req-v9',
    attemptId: 'first-cut',
    snapshotSha: composeSha,
    finalPath: finalRel,
    approvalRef: 'auth-001',
    approval: {
      approvalRef: 'auth-001',
      projectId: project.projectId,
      attemptId: 'first-cut',
      snapshotSha: composeSha,
      finalSha256: finalDigest,
    },
  });
  assert.equal(r1.releaseId, 'V9');
  assert.equal(r1.reused, false);

  assert.throws(
    () =>
      createRelease({
        repoDir: project.repoDir,
        homeDir: project.homeDir,
        projectId: project.projectId,
        releaseId: 'V9',
        requestId: 'req-other',
        attemptId: 'first-cut',
        snapshotSha: composeSha,
        finalPath: finalRel,
        approvalRef: 'auth-001',
      }),
    (err: unknown) => err instanceof ConflictError && err.message.includes('RELEASE_ID_TAKEN'),
  );

  assert.throws(
    () =>
      createRelease({
        repoDir: project.repoDir,
        homeDir: project.homeDir,
        projectId: project.projectId,
        releaseId: 'auto',
        requestId: 'req-stale',
        attemptId: 'first-cut',
        snapshotSha: composeSha,
        finalPath: finalRel,
        approvalRef: 'auth-001',
        approval: {
          approvalRef: 'auth-001',
          projectId: project.projectId,
          attemptId: 'first-cut',
          snapshotSha: composeSha,
          finalSha256: '0'.repeat(64),
        },
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('APPROVAL_STALE'),
  );

  const r2 = createRelease({
    repoDir: project.repoDir,
    homeDir: project.homeDir,
    projectId: project.projectId,
    releaseId: 'auto',
    requestId: 'req-auto',
    attemptId: 'first-cut',
    snapshotSha: composeSha,
    finalPath: finalRel,
    approvalRef: 'auth-001',
    sourceReleaseId: 'V9',
  });
  assert.equal(r2.releaseId, 'V10');
  assert.equal(r2.reused, false);

  // Move HEAD forward and confirm idempotency returns original V9
  fs.writeFileSync(path.join(project.repoDir, 'notes.txt'), 'moved head\n', 'utf8');
  stagePaths(project.repoDir, ['notes.txt']);
  const movedSha = commitSnapshot(project.repoDir, 'move head forward', {});
  assert.notEqual(movedSha, composeSha);

  const retry = createRelease({
    repoDir: project.repoDir,
    homeDir: project.homeDir,
    projectId: project.projectId,
    releaseId: 'auto',
    requestId: 'req-v9',
    attemptId: 'first-cut',
    snapshotSha: composeSha,
    finalPath: finalRel,
    approvalRef: 'auth-001',
  });
  assert.equal(retry.releaseId, 'V9');
  assert.equal(retry.reused, true);

  // Pending request retry
  writeReleaseRequest(project.homeDir, project.projectId, {
    projectId: project.projectId,
    requestId: 'req-pending',
    releaseId: 'V10',
    attemptId: 'first-cut',
    snapshotSha: composeSha,
    finalPath: finalRel,
    finalSha256: finalDigest,
    approvalRef: 'auth-001',
    status: 'pending',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const pendingRetry = createRelease({
    repoDir: project.repoDir,
    homeDir: project.homeDir,
    projectId: project.projectId,
    releaseId: 'auto',
    requestId: 'req-pending',
    attemptId: 'first-cut',
    snapshotSha: composeSha,
    finalPath: finalRel,
    approvalRef: 'auth-001',
  });
  assert.equal(pendingRetry.releaseId, 'V10');
  assert.equal(pendingRetry.reused, true);

  // M1 continuation: start attempt from V9 in a worktree (succeeds now that lfsObjectPath uses --git-common-dir)
  const v9Att = startAttempt({
    repoDir: project.repoDir,
    homeDir: project.homeDir,
    projectId: project.projectId,
    attemptId: 'att-v10',
    from: 'V9',
    taskId: 'task-v10',
  });
  assert.equal(v9Att.attempt.startSha, r1.snapshotSha);
  assert.equal(fs.existsSync(v9Att.attempt.worktreePath), true);

  // Also test attempt/change continuation on a repo with different SHA commit
  const m1Work = makeTempDir('vf-m1-cont-');
  prepareRepo(m1Work);
  fs.writeFileSync(path.join(m1Work, 'scene.json'), '{"v":1}\n', 'utf8');
  stagePaths(m1Work, ['scene.json']);
  const m1V1Sha = commitSnapshot(m1Work, 'm1 v1', {});
  createAnnotatedTag(m1Work, 'V1', m1V1Sha, JSON.stringify({
    format: 1, projectId: 'm1-proj', releaseId: 'V1', requestId: 'r1', attemptId: 'first-cut',
    snapshotSha: m1V1Sha, finalPath: 'scene.json', finalSha256: sha256File(path.join(m1Work, 'scene.json')).oid,
    bundleDigest: 'b', approvalRef: 'a', createdAt: new Date().toISOString(),
  }));
  const att = startAttempt({
    repoDir: m1Work,
    homeDir: project.homeDir,
    projectId: 'm1-proj',
    attemptId: 'att-v2',
    from: 'V1',
    taskId: 'task-v2',
  });
  assert.equal(att.attempt.startSha, m1V1Sha);
  const chg = beginChange({
    repoDir: att.attempt.worktreePath,
    projectId: 'm1-proj',
    attemptId: 'att-v2',
    changeId: 'chg-v2',
    taskId: 'task-v2',
    sourceReleaseId: 'V1',
    plan: {
      planSummary: 'Rework scene 2 assets',
      todo: [{ stage: 'assets', action: 'modify', reason: 'replace visual' }],
    },
  });
  assert.equal(chg.reused, false);
  fs.writeFileSync(path.join(att.attempt.worktreePath, 'rework-note.txt'), 'v2 rework\n', 'utf8');
  stagePaths(att.attempt.worktreePath, ['rework-note.txt']);
  const nextAttemptSha = commitSnapshot(att.attempt.worktreePath, 'rework commit', {});
  assert.notEqual(nextAttemptSha, m1V1Sha);

  // Diff two distinct snapshots (AC-T7)
  const diff = diffSnapshots({
    repoDir: project.repoDir,
    projectId: project.projectId,
    fromSha: shas.script ?? composeSha,
    toSha: composeSha,
  });
  assert.equal(diff.format, 1);
  assert.notEqual(diff.fromSha, diff.toSha);

  const rels = listReleases({ repoDir: project.repoDir, projectId: project.projectId });
  assert.deepEqual(rels.items.map((i) => i.releaseId), ['V9', 'V10']);
  const hist = traceSceneHistory({
    repoDir: project.repoDir,
    projectId: project.projectId,
    logicalSceneId: 'logical-sec_02',
  });
  assert.equal(hist.format, 1);
  assert.equal(hist.items.length, 2);
});

test('AC-T8: V4->V1->V3->V2->V4 restore drill checks LFS sha256 and for-each-ref', () => {
  const repoDir = makeTempDir('vf-t8-repo-');
  prepareRepo(repoDir);
  const shas: Record<string, string> = {};
  const digests: Record<string, string> = {};
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  for (const tag of ['V1', 'V2', 'V3', 'V4']) {
    const file = path.join(repoDir, 'artifacts', 'final.txt');
    fs.writeFileSync(file, `real-video-bytes-${tag}\n`, 'utf8');
    digests[tag] = sha256File(file).oid;
    stagePaths(repoDir, ['artifacts/final.txt']);
    shas[tag] = commitSnapshot(repoDir, `release ${tag}`, {});
    createAnnotatedTag(repoDir, tag, shas[tag]!, `${tag}\n`);
  }

  const refsBefore = forEachRef(repoDir);
  const worktreeEntries = fs
    .readdirSync(repoDir)
    .filter((entry) => entry !== '.git')
    .map((entry) => {
      const full = path.join(repoDir, entry);
      return { full, mode: fs.lstatSync(full).mode & 0o777 };
    });
  for (const [idx, tag] of ['V4', 'V1', 'V3', 'V2', 'V4'].entries()) {
    const dest = path.join(makeTempDir(`vf-t8-d${idx}-`), 'out');
    for (const entry of worktreeEntries) {
      fs.chmodSync(entry.full, 0o000);
    }
    try {
      const restored = restoreRelease({ repoDir, projectId: 'proj-t8', at: tag, destDir: dest });
      assert.equal(restored.refsUnchanged, true);
      assert.equal(restored.snapshotSha, shas[tag]);
      assert.equal(sha256File(path.join(dest, 'artifacts', 'final.txt')).oid, digests[tag]);
    } finally {
      for (const entry of worktreeEntries) {
        fs.chmodSync(entry.full, entry.mode);
      }
    }
  }
  assert.equal(forEachRef(repoDir), refsBefore);
});

test('AC-T9: archiveStage blocks branch drift and rework gate blocks false skip without moving tags', () => {
  const repoDir = makeTempDir('vf-t9-repo-');
  const homeDir = makeTempDir('vf-t9-home-');
  prepareRepo(repoDir);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  stagePaths(repoDir, ['a.txt']);
  const sha = commitSnapshot(repoDir, 'seed', {});
  createAnnotatedTag(repoDir, 'V1', sha, 'V1\n');
  const tagBefore = readTag(repoDir, 'V1');

  assert.throws(
    () =>
      archiveStage({
        repoDir,
        homeDir,
        projectId: 'proj-t9',
        attemptId: 'wrong-branch',
        changeId: 'chg-t9',
        taskId: 't-drift',
        archiveTaskId: 'at-drift',
        runId: 'run-drift',
        stage: 'assets',
        issueRef: 'ISSUE-110',
        baseSha: sha,
        paths: ['a.txt'],
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('BRANCH_MISMATCH'),
  );

  beginChange({
    repoDir,
    projectId: 'proj-t9',
    attemptId: 'att-t9',
    changeId: 'chg-t9',
    taskId: 't-9',
    plan: {
      planSummary: 'guard test',
      todo: [{ stage: 'assets', action: 'modify', reason: 'must redo assets' }],
    },
  });

  assert.throws(
    () => assertReworkGate({ repoDir, changeId: 'chg-t9', stage: 'edit' }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('REWORK_ORDER'),
  );
  assert.throws(
    () =>
      assertReworkGate({
        repoDir,
        changeId: 'chg-t9',
        stage: 'assets',
        checkpointMetadata: { vf_change_id: 'foreign-change' },
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('STALE_CHECKPOINT'),
  );
  assert.deepEqual(readTag(repoDir, 'V1'), tagBefore);
  assert.equal(headSha(repoDir), sha);
});
