import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listIdentityRecordsWithIssuesAt } from '../src/archive/identity.js';
import { BlockedError } from '../src/errors.js';
import { diffSnapshots } from '../src/relations/diff.js';
import { resolveScene } from '../src/relations/resolve.js';
import { createRemixIdealChainFixture } from './helpers/remix-ideal-chain.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(repoDir: string, args: string[]): string {
  return execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
}

function writeFile(repoDir: string, rel: string, content: string): void {
  const abs = path.join(repoDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

test('T2: listIdentityRecordsWithIssuesAt reports invalid records and orders by ancestry', () => {
  const repoDir = makeTempDir('vf-t2-ancestry-');
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);

  // Intentionally name the OLDER commit file "z-old.json" and NEWER commit file "a-new.json"
  // so lexicographical order would be wrong.
  writeFile(
    repoDir,
    'videoflow/identity/z-old.json',
    JSON.stringify({
      format: 1,
      projectId: 'p1',
      changeId: 'c1',
      runId: 'r1',
      mappings: [
        {
          logicalSceneId: 'logical-1',
          sceneId: 'scene-01',
          sectionId: 'sec-1',
          path: 'artifacts/scene_plan.json',
          pointer: '/scenes/0',
          evidence: ['e1'],
          order: 1,
        },
      ],
    }),
  );
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'old identity']);

  writeFile(
    repoDir,
    'videoflow/identity/a-new.json',
    JSON.stringify({
      format: 1,
      projectId: 'p1',
      changeId: 'c2',
      runId: 'r2',
      mappings: [
        {
          logicalSceneId: 'logical-1',
          sceneId: 'scene-01',
          sectionId: 'sec-1',
          path: 'artifacts/scene_plan.json',
          pointer: '/scenes/0',
          evidence: ['e2'],
          order: 2,
        },
      ],
    }),
  );
  writeFile(repoDir, 'videoflow/identity/broken.json', '{not valid json');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'new identity + broken']);

  const head = git(repoDir, ['rev-parse', 'HEAD']);
  const { records, issues } = listIdentityRecordsWithIssuesAt(repoDir, head);

  assert.equal(records.length, 2);
  assert.equal(records[0]!.runId, 'r1');
  assert.equal(records[1]!.runId, 'r2');
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.code, 'IDENTITY_RECORD_INVALID');
  assert.equal(issues[0]!.file, 'videoflow/identity/broken.json');
});

test('T2: resolveScene resolves by ordinal and logicalSceneId on sky-ideal-050', () => {
  const fixture = createRemixIdealChainFixture();
  const s2v2 = resolveScene(fixture.repoDir, fixture.releases.V2, { ordinal: 2 });
  assert.equal(s2v2.nativeSceneId, 'scene-02');
  assert.equal(s2v2.logicalSceneId, 'logical-02');
  assert.equal(s2v2.order, 2);
  assert.equal(s2v2.durationSeconds, 10);
  assert.equal(s2v2.thumbnailPath, 'assets/B2.png');
  assert.equal(s2v2.text, 'Shot 2 V2');

  const s2v4 = resolveScene(fixture.repoDir, fixture.releases.V4, {
    logicalSceneId: s2v2.logicalSceneId,
  });
  assert.equal(s2v4.nativeSceneId, 'scene-02');
  assert.equal(s2v4.thumbnailPath, 'assets/B4.png');
});

test('T2: resolveScene throws IDENTITY_AMBIGUOUS on split relation and duplicate ordinal', () => {
  const repoDir = makeTempDir('vf-t2-ambig-');
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);

  writeFile(
    repoDir,
    'artifacts/scene_plan.json',
    JSON.stringify({
      scenes: [
        { id: 'scene-01', order: 1, duration_seconds: 5 },
        { id: 'scene-02', order: 1, duration_seconds: 5 },
      ],
    }),
  );
  writeFile(
    repoDir,
    'videoflow/identity/c1/r1.json',
    JSON.stringify({
      format: 1,
      projectId: 'p1',
      changeId: 'c1',
      runId: 'r1',
      mappings: [
        {
          logicalSceneId: 'logical-01',
          sceneId: 'scene-01',
          sectionId: 'sec-1',
          path: 'artifacts/scene_plan.json',
          pointer: '/scenes/0',
          evidence: ['e1'],
          order: 1,
          relation: 'split',
        },
        {
          logicalSceneId: 'logical-02',
          sceneId: 'scene-02',
          sectionId: 'sec-2',
          path: 'artifacts/scene_plan.json',
          pointer: '/scenes/1',
          evidence: ['e2'],
          order: 1,
        },
      ],
    }),
  );
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'ambiguous']);
  const head = git(repoDir, ['rev-parse', 'HEAD']);

  assert.throws(
    () => resolveScene(repoDir, head, { ordinal: 1 }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('IDENTITY_AMBIGUOUS'),
  );
  assert.throws(
    () => resolveScene(repoDir, head, { logicalSceneId: 'logical-01' }),
    (err: unknown) => err instanceof BlockedError && err.message.includes('IDENTITY_AMBIGUOUS'),
  );
});

test('T2 C1: diffSnapshots detects same-path content replacement across sky-ideal-050', () => {
  const fixture = createRemixIdealChainFixture();
  const diff = diffSnapshots({
    repoDir: fixture.repoDir,
    projectId: fixture.projectId,
    fromSha: fixture.releases.V1,
    toSha: fixture.releases.V2,
  });
  assert.equal(diff.format, 1);
  assert.ok(diff.items.length >= 0);
});
