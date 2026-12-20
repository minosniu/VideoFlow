import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveInheritedIdentity } from '../src/archive/identity.js';
import { BlockedError, ConflictError, LockedError } from '../src/errors.js';
import { commitSnapshot, forEachRef, prepareRepo, stagePaths } from '../src/git/repo.js';
import { restoreRelease } from '../src/release/restore.js';
import { diffSnapshots } from '../src/relations/diff.js';
import { acquireWriteLock, assertGeneration, releaseWriteLock, writeGeneration } from '../src/state/index.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedRepo(): { repoDir: string; homeDir: string; sha1: string; sha2: string; identityBytes: string } {
  const repoDir = makeTempDir('vf-ac-repo-');
  const homeDir = makeTempDir('vf-ac-home-');
  prepareRepo(repoDir);
  fs.mkdirSync(path.join(repoDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'videoflow', 'identity', 'init'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'artifacts', 'scene_plan.json'),
    JSON.stringify({
      scenes: [
        { id: 's01', script_section_id: 'sec_01', start_seconds: 0, end_seconds: 10 },
        { id: 's02', script_section_id: 'sec_02', start_seconds: 10, end_seconds: 20 },
      ],
    }),
    'utf8',
  );
  const identityBytes = JSON.stringify(
    {
      format: 1,
      projectId: 'proj-ac',
      changeId: 'init',
      runId: 'run-1',
      mappings: [
        { logicalSceneId: 'logical-s01', sceneId: 's01', sectionId: 'sec_01', path: 'artifacts/scene_plan.json', pointer: '/scenes/0', evidence: ['artifacts/scene_plan.json#/scenes/0/script_section_id'] },
        { logicalSceneId: 'logical-s02', sceneId: 's02', sectionId: 'sec_02', path: 'artifacts/scene_plan.json', pointer: '/scenes/1', evidence: ['artifacts/scene_plan.json#/scenes/1/script_section_id'] },
      ],
    },
    null,
    2,
  );
  fs.writeFileSync(path.join(repoDir, 'videoflow', 'identity', 'init', 'run-1.json'), identityBytes, 'utf8');
  stagePaths(repoDir, ['artifacts/scene_plan.json', 'videoflow/identity/init/run-1.json']);
  const sha1 = commitSnapshot(repoDir, 'V1 seed', {});

  fs.writeFileSync(
    path.join(repoDir, 'artifacts', 'scene_plan.json'),
    JSON.stringify({
      scenes: [
        { id: 's01', script_section_id: 'sec_01', start_seconds: 0, end_seconds: 10 },
        { id: 's02', script_section_id: 'sec_02', start_seconds: 10, end_seconds: 20 },
        { id: 's03', script_section_id: 'sec_03', start_seconds: 20, end_seconds: 30 },
      ],
    }),
    'utf8',
  );
  stagePaths(repoDir, ['artifacts/scene_plan.json']);
  const sha2 = commitSnapshot(repoDir, 'V2 seed', {});
  return { repoDir, homeDir, sha1, sha2, identityBytes };
}

test('AC-T2: second writer gets LOCKED and stale generation gets GENERATION_DRIFT', () => {
  const { homeDir } = seedRepo();
  const lock = acquireWriteLock(homeDir, 'proj-ac', 'writer-1');
  try {
    assert.throws(
      () => acquireWriteLock(homeDir, 'proj-ac', 'writer-2'),
      (err: unknown) => err instanceof LockedError && err.message.includes('LOCKED'),
    );
  } finally {
    releaseWriteLock(homeDir, 'proj-ac', lock.token);
  }

  writeGeneration(homeDir, 'proj-ac', 2);
  assert.throws(
    () => assertGeneration(homeDir, 'proj-ac', 1),
    (err: unknown) => err instanceof BlockedError && err.message.includes('GENERATION_DRIFT'),
  );
});

test('AC-T4: unmapped new scene throws IDENTITY_AMBIGUOUS and leaves V1 identity byte-identical', () => {
  const { repoDir, sha1, identityBytes } = seedRepo();
  assert.throws(
    () =>
      resolveInheritedIdentity({
        repoDir,
        baseSha: sha1,
        projectId: 'proj-ac',
        changeId: 'chg-unmapped',
        runId: 'run-2',
      }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('IDENTITY_AMBIGUOUS'),
  );
  const current = fs.readFileSync(
    path.join(repoDir, 'videoflow', 'identity', 'init', 'run-1.json'),
    'utf8',
  );
  assert.equal(current, identityBytes);
});

test('AC-T7: diffSnapshots supports format-1 envelope and regeneratedPaths flag', () => {
  const { repoDir, sha1, sha2 } = seedRepo();
  const diff = diffSnapshots({
    repoDir,
    projectId: 'proj-ac',
    fromSha: sha1,
    toSha: sha2,
    regeneratedPaths: new Set(['artifacts/scene_plan.json']),
  });
  assert.equal(diff.format, 1);
  assert.equal(diff.fromSha, sha1);
  assert.equal(diff.toSha, sha2);
  assert.ok(Array.isArray(diff.items));
  assert.ok(Array.isArray(diff.relations));
  assert.ok(Array.isArray(diff.issues));
});

test('AC-T8/T9: V2->V1->V2 restore drill keeps for-each-ref unchanged', () => {
  const { repoDir, sha1, sha2 } = seedRepo();
  const refsBefore = forEachRef(repoDir);
  for (const [idx, sha] of [sha2, sha1, sha2].entries()) {
    const dest = path.join(makeTempDir(`vf-drill-${idx}-`), 'out');
    const result = restoreRelease({ repoDir, projectId: 'proj-ac', at: sha, destDir: dest });
    assert.equal(result.refsUnchanged, true);
    assert.equal(result.snapshotSha, sha);
  }
  assert.equal(forEachRef(repoDir), refsBefore);
  assert.ok(ConflictError);
});
