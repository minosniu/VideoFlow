import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { beginChange } from '../src/archive/change.js';
import { assertReworkGate } from '../src/archive/rework.js';
import { BlockedError, ConflictError } from '../src/errors.js';
import { commitSnapshot, createAnnotatedTag, forEachRef, headSha, prepareRepo, readTag, stagePaths } from '../src/git/repo.js';
import { sha256File } from '../src/git/index.js';
import { createRelease } from '../src/release/release.js';
import { restoreRelease } from '../src/release/restore.js';
import { diffSnapshots } from '../src/relations/diff.js';
import { listReleases, traceSceneHistory } from '../src/relations/history.js';
import { writeReleaseRequest } from '../src/state/store.js';
import { buildSkyBlueChain } from './helpers/sky-blue-chain.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('AC-T3: release auto-number, idempotency after HEAD move, RELEASE_ID_TAKEN, APPROVAL_STALE, pending retry', async () => {
  const { project, shas } = await buildSkyBlueChain();
  const composeSha = shas.publish ?? shas.compose ?? headSha(project.repoDir);
  const finalRel = 'exports/run-01/video/output.mp4';
  const finalAbs = path.join(project.repoDir, finalRel);
  const finalDigest = sha256File(finalAbs).oid;

  // 1. Create V9 using explicit ID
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

  // 2. Taken ID with different request -> ConflictError (RELEASE_ID_TAKEN)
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

  // 3. Stale approval -> BlockedError (APPROVAL_STALE)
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

  // 4. --release auto allocates V10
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

  // 5. Move HEAD forward and verify same request returns original V9 (idempotency after HEAD move)
  fs.writeFileSync(path.join(project.repoDir, 'notes.txt'), 'moved head\n', 'utf8');
  stagePaths(project.repoDir, ['notes.txt']);
  commitSnapshot(project.repoDir, 'move head forward', {});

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

  // 6. Pending request retry (simulates tag created, receipt/record update interrupted)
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

  // Phase 1 M1: listReleases and traceSceneHistory span both releases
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

test('AC-T8: V4->V1->V3->V2->V4 restore drill preserves sha256 and for-each-ref', () => {
  const repoDir = makeTempDir('vf-t8-repo-');
  prepareRepo(repoDir);
  const shas: Record<string, string> = {};
  for (const tag of ['V1', 'V2', 'V3', 'V4']) {
    fs.writeFileSync(path.join(repoDir, 'final.txt'), `content-${tag}\n`, 'utf8');
    stagePaths(repoDir, ['final.txt']);
    shas[tag] = commitSnapshot(repoDir, `release ${tag}`, {});
    createAnnotatedTag(repoDir, tag, shas[tag]!, `${tag}\n`);
  }

  const refsBefore = forEachRef(repoDir);
  for (const [idx, tag] of ['V4', 'V1', 'V3', 'V2', 'V4'].entries()) {
    const dest = path.join(makeTempDir(`vf-t8-d${idx}-`), 'out');
    const restored = restoreRelease({ repoDir, projectId: 'proj-t8', at: tag, destDir: dest });
    assert.equal(restored.refsUnchanged, true);
    assert.equal(restored.snapshotSha, shas[tag]);
    assert.equal(fs.readFileSync(path.join(dest, 'final.txt'), 'utf8'), `content-${tag}\n`);
  }
  assert.equal(forEachRef(repoDir), refsBefore);
});

test('AC-T9: rework gate and stale checkpoint leave release tags untouched', () => {
  const repoDir = makeTempDir('vf-t9-repo-');
  prepareRepo(repoDir);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  stagePaths(repoDir, ['a.txt']);
  const sha = commitSnapshot(repoDir, 'seed', {});
  createAnnotatedTag(repoDir, 'V1', sha, 'V1\n');
  const tagBefore = readTag(repoDir, 'V1');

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

  const d = diffSnapshots({
    repoDir,
    projectId: 'proj-t9',
    fromSha: sha,
    toSha: sha,
    regeneratedPaths: new Set(['a.txt']),
  });
  assert.equal(d.format, 1);
  assert.equal(d.fromSha, sha);
  assert.equal(d.toSha, sha);
});
