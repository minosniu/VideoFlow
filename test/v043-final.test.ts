import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archiveStage } from '../src/archive/archive.js';
import { BlockedError } from '../src/errors.js';
import { commitSnapshot, createAnnotatedTag, forEachRef, headSha, isAncestor, prepareRepo, readTagObject, resolveTagOid, stagePaths } from '../src/git/repo.js';

function readTag(repoDir: string, tag: string) {
  const oid = resolveTagOid(repoDir, tag);
  return oid ? readTagObject(repoDir, oid, tag) : null;
}
import { parseLfsPointer, sha256File, showFileAt } from '../src/git/index.js';
import { beginChange } from '../src/archive/change.js';
import { createRelease } from '../src/release/release.js';
import { restoreRelease } from '../src/release/restore.js';
import { diffSnapshots } from '../src/relations/diff.js';
import { startAttempt } from '../src/workspaces/attempt.js';
import { buildSkyBlueChain } from './helpers/sky-blue-chain.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('AC-T7: diffSnapshots detects content-replaced, renamed, derived-rebuild, reused, and regenerated-identical', () => {
  const repoDir = makeTempDir('vf-t7-types-');
  prepareRepo(repoDir);
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'stages'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });

  fs.mkdirSync(path.join(repoDir, 'videoflow', 'identity', 'init'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'videoflow', 'identity', 'init', 'r1.json'), JSON.stringify({
    format: 1,
    projectId: 'proj-t7',
    changeId: 'init',
    runId: 'r1',
    mappings: [
      { logicalSceneId: 'logical-s01', sceneId: 's01', sectionId: 'sec_01', path: 'artifacts/scene_plan.json', pointer: '/scenes/0', evidence: ['e'] },
      { logicalSceneId: 'logical-s02', sceneId: 's02', sectionId: 'sec_02', path: 'artifacts/scene_plan.json', pointer: '/scenes/1', evidence: ['e'] },
    ],
  }), 'utf8');
  fs.writeFileSync(path.join(repoDir, 'videoflow', 'stages', 's1.json'), JSON.stringify({
    format: 1,
    projectId: 'proj-t7',
    pipeline: 'p',
    stage: 'assets',
    attemptId: 'first-cut',
    changeId: 'c1',
    taskId: 't1',
    archiveTaskId: 'at1',
    runId: 's1',
    retryCount: 0,
    baseSha: '0'.repeat(40),
    events: [
      { eventId: 'e-reused', action: 'generate', inputs: [], path: 'assets/reused.txt', content: { storage: 'git', blobId: '1'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-regen', action: 'generate', inputs: [], path: 'assets/regen.txt', content: { storage: 'git', blobId: '2'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-rep', action: 'generate', inputs: [], path: 'assets/replaced.txt', content: { storage: 'git', blobId: '3'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-ren', action: 'generate', inputs: [], path: 'assets/old-name.txt', content: { storage: 'git', blobId: '4'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-mix', action: 'derive', inputs: [], path: 'assets/mix.wav', role: 'other', content: { storage: 'git', blobId: '5'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-ord', action: 'generate', inputs: [], path: 'assets/ord.txt', logicalSceneId: 'logical-s01', content: { storage: 'git', blobId: '8'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-diffid', action: 'generate', inputs: [], path: 'assets/diffid.txt', logicalSceneId: 'logical-s01', content: { storage: 'git', blobId: '9'.repeat(40), bytes: 1 }, evidence: [] },
    ],
  }), 'utf8');
  stagePaths(repoDir, ['videoflow/identity/init/r1.json', 'videoflow/stages/s1.json']);
  const sha1 = commitSnapshot(repoDir, 'snap 1', {});

  fs.writeFileSync(path.join(repoDir, 'videoflow', 'identity', 'init', 'r1.json'), JSON.stringify({
    format: 1,
    projectId: 'proj-t7',
    changeId: 'init',
    runId: 'r1',
    mappings: [
      { logicalSceneId: 'logical-s02', sceneId: 's02', sectionId: 'sec_02', path: 'artifacts/scene_plan.json', pointer: '/scenes/0', evidence: ['e'] },
      { logicalSceneId: 'logical-s01', sceneId: 's01', sectionId: 'sec_01', path: 'artifacts/scene_plan.json', pointer: '/scenes/1', evidence: ['e'] },
    ],
  }), 'utf8');
  fs.writeFileSync(path.join(repoDir, 'videoflow', 'stages', 's1.json'), JSON.stringify({
    format: 1,
    projectId: 'proj-t7',
    pipeline: 'p',
    stage: 'assets',
    attemptId: 'first-cut',
    changeId: 'c2',
    taskId: 't2',
    archiveTaskId: 'at2',
    runId: 's1',
    retryCount: 0,
    baseSha: sha1,
    events: [
      { eventId: 'e-reused', action: 'generate', inputs: [], path: 'assets/reused.txt', content: { storage: 'git', blobId: '1'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-regen', action: 'generate', inputs: [], path: 'assets/regen.txt', content: { storage: 'git', blobId: '2'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-rep', action: 'generate', inputs: [], path: 'assets/replaced.txt', content: { storage: 'git', blobId: '6'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-ren', action: 'generate', inputs: [], path: 'assets/new-name.txt', content: { storage: 'git', blobId: '4'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-mix', action: 'derive', inputs: [], path: 'assets/mix.wav', role: 'other', content: { storage: 'git', blobId: '7'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-ord', action: 'generate', inputs: [], path: 'assets/ord.txt', logicalSceneId: 'logical-s01', content: { storage: 'git', blobId: '8'.repeat(40), bytes: 1 }, evidence: [] },
      { eventId: 'e-diffid', action: 'generate', inputs: [], path: 'assets/diffid.txt', logicalSceneId: 'logical-s02', content: { storage: 'git', blobId: '9'.repeat(40), bytes: 1 }, evidence: [] },
    ],
  }), 'utf8');
  stagePaths(repoDir, ['videoflow/identity/init/r1.json', 'videoflow/stages/s1.json']);
  const sha2 = commitSnapshot(repoDir, 'snap 2', {});

  const diff = diffSnapshots({
    repoDir,
    projectId: 'proj-t7',
    fromSha: sha1,
    toSha: sha2,
    regeneratedPaths: new Set(['assets/regen.txt']),
  });
  assert.equal(diff.format, 1);
  assert.notEqual(diff.fromSha, diff.toSha);
  const byPath = new Map(diff.items.map((item) => [item.path, item.changeType]));
  assert.equal(byPath.get('assets/reused.txt'), 'reused');
  assert.equal(byPath.get('assets/regen.txt'), 'regenerated-identical');
  assert.equal(byPath.get('assets/replaced.txt'), 'content-replaced');
  assert.equal(byPath.get('assets/new-name.txt'), 'renamed');
  assert.equal(byPath.get('assets/mix.wav'), 'derived-rebuild');
  assert.equal(byPath.get('assets/ord.txt'), 'reordered');
  assert.notEqual(byPath.get('assets/diffid.txt'), 'reordered');
});

test('AC-T8: real Git LFS tracked final retains OID and sha256 across V4->V1->V3->V2->V4 tags', () => {
  const repoDir = makeTempDir('vf-t8-lfs-');
  prepareRepo(repoDir);
  fs.mkdirSync(path.join(repoDir, 'exports'), { recursive: true });
  const shas: Record<string, string> = {};
  const oids: Record<string, string> = {};
  for (const tag of ['V1', 'V2', 'V3', 'V4']) {
    const file = path.join(repoDir, 'exports', 'final.mp4');
    fs.writeFileSync(file, `real-lfs-bytes-${tag}\n`, 'utf8');
    oids[tag] = sha256File(file).oid;
    stagePaths(repoDir, ['.gitattributes', '.gitignore', 'exports/final.mp4']);
    shas[tag] = commitSnapshot(repoDir, `release ${tag}`, {});
    createAnnotatedTag(repoDir, tag, shas[tag]!, `${tag}\n`);
  }

  const refsBefore = forEachRef(repoDir);
  for (const [idx, tag] of ['V4', 'V1', 'V3', 'V2', 'V4'].entries()) {
    const pointer = parseLfsPointer(showFileAt(repoDir, shas[tag]!, 'exports/final.mp4'));
    assert.ok(pointer, `expected LFS pointer at ${tag}`);
    assert.equal(pointer.oid, oids[tag]);
    // Verify restored real bytes match OID (not a pointer) via object store + restoreRelease
    const objPath = path.join(repoDir, '.git', 'lfs', 'objects', pointer.oid.slice(0, 2), pointer.oid.slice(2, 4), pointer.oid);
    assert.equal(fs.existsSync(objPath), true, `expected LFS object for ${tag}`);
    assert.equal(sha256File(objPath).oid, oids[tag]);
    const headText = fs.readFileSync(objPath, 'utf8');
    assert.equal(headText.startsWith('version https://git-lfs.github.com/spec/v1'), false);

    const dest = path.join(makeTempDir(`vf-t8-rest-${idx}-`), 'out');
    const restored = restoreRelease({ repoDir, projectId: 'proj-t8', at: tag, destDir: dest });
    assert.equal(restored.refsUnchanged, true);
    assert.equal(restored.snapshotSha, shas[tag]);
    const restoredFile = path.join(dest, 'exports', 'final.mp4');
    assert.equal(sha256File(restoredFile).oid, oids[tag]);
    assert.equal(fs.readFileSync(restoredFile, 'utf8').startsWith('version https://git-lfs.github.com/spec/v1'), false);
  }
  assert.equal(isAncestor(repoDir, shas.V1!, shas.V4!), true);
  assert.notEqual(shas.V4, shas.V1);
  assert.equal(forEachRef(repoDir), refsBefore);
});

test('AC-T9: late task (BASE_DRIFT) is blocked without moving HEAD or tags', () => {
  const repoDir = makeTempDir('vf-t9-late-');
  const homeDir = makeTempDir('vf-t9-late-home-');
  prepareRepo(repoDir);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  stagePaths(repoDir, ['a.txt']);
  const sha1 = commitSnapshot(repoDir, 'v1', {});
  createAnnotatedTag(repoDir, 'V1', sha1, 'V1\n');
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v2\n', 'utf8');
  stagePaths(repoDir, ['a.txt']);
  const sha2 = commitSnapshot(repoDir, 'v2', {});
  const tagBefore = readTag(repoDir, 'V1');

  assert.throws(
    () =>
      archiveStage({
        repoDir,
        homeDir,
        projectId: 'proj-t9-late',
        attemptId: 'main',
        changeId: 'chg-late',
        taskId: 't-late',
        archiveTaskId: 'at-late',
        runId: 'run-late',
        stage: 'assets',
        issueRef: 'ISSUE-110',
        baseSha: sha1,
        paths: ['a.txt'],
      }),
    (err: unknown) =>
      err instanceof BlockedError &&
      (err.message.includes('BASE_DRIFT') || err.message.includes('BRANCH_MISMATCH')),
  );
  assert.equal(headSha(repoDir), sha2);
  assert.deepEqual(readTag(repoDir, 'V1'), tagBefore);
});

test('M1: V1 -> startAttempt -> beginChange -> assets rework -> V2 auto-release preserves V1', async () => {
  const { project, shas } = await buildSkyBlueChain();
  const v1Base = shas.publish ?? shas.compose ?? headSha(project.repoDir);
  const finalRel = 'exports/run-01/video/output.mp4';
  const v1FinalSha256 = sha256File(path.join(project.repoDir, finalRel)).oid;

  const r1 = createRelease({
    repoDir: project.repoDir,
    homeDir: project.homeDir,
    projectId: project.projectId,
    releaseId: 'V1',
    requestId: 'm1-req-v1',
    attemptId: 'first-cut',
    snapshotSha: v1Base,
    finalPath: finalRel,
    approvalRef: 'auth-001',
    allowRealV1: true,
  });
  assert.equal(r1.releaseId, 'V1');
  const v1TagBefore = readTag(project.repoDir, 'V1');

  const att = startAttempt({
    repoDir: project.repoDir,
    homeDir: project.homeDir,
    projectId: project.projectId,
    attemptId: 'att-v2',
    from: 'V1',
    taskId: 'task-m1-v2',
  });
  assert.equal(att.attempt.startSha, r1.snapshotSha);

  beginChange({
    repoDir: att.attempt.worktreePath,
    projectId: project.projectId,
    attemptId: 'att-v2',
    changeId: 'chg-m1-v2',
    taskId: 'task-m1-v2',
    sourceReleaseId: 'V1',
    plan: {
      planSummary: 'Rework assets stage for V2',
      todo: [{ stage: 'assets', action: 'modify', reason: 'update asset' }],
    },
  });

  // Write valid test prerequisite decision_log.json with approval_policy + human_approved checkpoint
  fs.writeFileSync(
    path.join(att.attempt.worktreePath, 'decision_log.json'),
    JSON.stringify({
      decisions: [
        {
          decision_id: 'd-preauth',
          stage: 'assets',
          category: 'approval_policy',
          selected: 'preauth',
          reason: 'Authorized M1 fixture rework test',
        },
      ],
    }, null, 2),
    'utf8',
  );
  const cpPath = path.join(att.attempt.worktreePath, 'checkpoints', 'assets.json');
  const cp = fs.existsSync(cpPath) ? (JSON.parse(fs.readFileSync(cpPath, 'utf8')) as Record<string, unknown>) : { status: 'completed' };
  cp.status = 'completed';
  cp.human_approved = true;
  cp.metadata = { ...(cp.metadata && typeof cp.metadata === 'object' ? (cp.metadata as Record<string, unknown>) : {}), vf_change_id: 'chg-m1-v2' };
  fs.mkdirSync(path.dirname(cpPath), { recursive: true });
  fs.writeFileSync(cpPath, JSON.stringify(cp, null, 2), 'utf8');

  const notePath = path.join(att.attempt.worktreePath, 'artifacts', 'rework-v2.txt');
  fs.writeFileSync(notePath, 'v2 rework asset note\n', 'utf8');

  const archived = archiveStage({
    repoDir: att.attempt.worktreePath,
    homeDir: project.homeDir,
    projectId: project.projectId,
    attemptId: 'att-v2',
    changeId: 'chg-m1-v2',
    taskId: 'task-m1-v2',
    archiveTaskId: 'arch-m1-v2',
    runId: 'run-m1-v2',
    stage: 'assets',
    issueRef: 'ISSUE-110',
    baseSha: r1.snapshotSha,
    paths: ['artifacts/rework-v2.txt', 'checkpoints/assets.json', 'decision_log.json', 'videoflow/changes/chg-m1-v2.json'],
  });
  assert.notEqual(archived.snapshotSha, r1.snapshotSha);

  const r2 = createRelease({
    repoDir: att.attempt.worktreePath,
    homeDir: project.homeDir,
    projectId: project.projectId,
    releaseId: 'auto',
    requestId: 'm1-req-v2',
    attemptId: 'att-v2',
    snapshotSha: archived.snapshotSha,
    finalPath: finalRel,
    approvalRef: 'auth-001',
    sourceReleaseId: 'V1',
  });
  assert.equal(r2.releaseId, 'V2');
  assert.notEqual(r2.snapshotSha, r1.snapshotSha);
  assert.equal(isAncestor(project.repoDir, r1.snapshotSha, r2.snapshotSha), true);
  assert.deepEqual(readTag(project.repoDir, 'V1'), v1TagBefore);
  assert.equal(sha256File(path.join(project.repoDir, finalRel)).oid, v1FinalSha256);
});
