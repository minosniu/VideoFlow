import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveCurrentView } from '../src/relations/release-graph.js';
import { startLocalServer } from '../src/service/server.js';
import {
  readActiveWorkspace,
  readUnfinishedOps,
  SwitchCommittedLogError,
  switchToRelease,
} from '../src/workspaces/switch.js';
import { readGeneration } from '../src/state/store.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(repoDir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
}

function createAnnotatedReleaseTag(
  repoDir: string,
  opts: {
    releaseId: string;
    projectId: string;
    snapshotSha: string;
    attemptId?: string;
    finalPath?: string;
    extraMessage?: string;
  },
): string {
  const body = {
    format: 1,
    projectId: opts.projectId,
    releaseId: opts.releaseId,
    requestId: `req-${opts.releaseId}`,
    attemptId: opts.attemptId ?? `att-${opts.releaseId.toLowerCase()}`,
    snapshotSha: opts.snapshotSha,
    finalPath: opts.finalPath ?? 'exports/out.mp4',
    finalSha256: '0'.repeat(64),
    bundleDigest: '1'.repeat(64),
    approvalRef: 'approval-1',
    createdAt: '2026-12-22T00:00:00.000Z',
  };
  const msg = `${opts.extraMessage ?? `Release ${opts.releaseId}`}\n\n${JSON.stringify(body, null, 2)}\n`;
  git(repoDir, ['tag', '-f', '-a', opts.releaseId, opts.snapshotSha, '-m', msg]);
  return git(repoDir, ['rev-parse', `refs/tags/${opts.releaseId}`]);
}

function setupRepo() {
  const root = makeTempDir('vf-v056-sw-');
  const repoDir = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Test']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'one\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'first snapshot']);
  const sha1 = git(repoDir, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'two\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'second snapshot']);
  const sha2 = git(repoDir, ['rev-parse', 'HEAD']);
  return { root, repoDir, homeDir, sha1, sha2 };
}

test('T2: tag rewrite in afterTagResolved, duringLfs (moved & recreated same SHA), deleted, wrong project, branch collision', () => {
  const { root, repoDir, homeDir, sha1, sha2 } = setupRepo();
  const projectId = 'proj-a';
  try {
    createAnnotatedReleaseTag(repoDir, { releaseId: 'V2', projectId, snapshotSha: sha1 });
    createAnnotatedReleaseTag(repoDir, { releaseId: 'V3', projectId, snapshotSha: sha2 });
    const gen = readGeneration(homeDir, projectId);

    // Baseline switch to V2 succeeds
    const recV2 = switchToRelease({
      homeDir,
      repoDir,
      projectId,
      releaseId: 'V2',
      expectedSnapshotSha: sha1,
      expectedGeneration: gen,
    });
    assert.equal(recV2.ref, 'V2');
    assert.equal(recV2.snapshotSha, sha1);

    // 1. Tag rewrite in afterTagResolved -> RELEASE_STALE, old record intact
    assert.throws(
      () =>
        switchToRelease({
          homeDir,
          repoDir,
          projectId,
          releaseId: 'V3',
          expectedSnapshotSha: sha2,
          expectedGeneration: gen,
          hooks: {
            afterTagResolved: () => {
              createAnnotatedReleaseTag(repoDir, { releaseId: 'V3', projectId, snapshotSha: sha1 });
            },
          },
        }),
      /RELEASE_STALE/,
    );
    assert.equal(readActiveWorkspace(homeDir, projectId)?.ref, 'V2');

    // Restore V3 to sha2
    createAnnotatedReleaseTag(repoDir, { releaseId: 'V3', projectId, snapshotSha: sha2 });

    // 2. Tag rewrite in duringLfs (moved to another SHA) -> RELEASE_STALE
    assert.throws(
      () =>
        switchToRelease({
          homeDir,
          repoDir,
          projectId,
          releaseId: 'V3',
          expectedSnapshotSha: sha2,
          expectedGeneration: gen,
          hooks: {
            duringLfs: () => {
              createAnnotatedReleaseTag(repoDir, { releaseId: 'V3', projectId, snapshotSha: sha1 });
            },
          },
        }),
      /RELEASE_STALE/,
    );
    assert.equal(readActiveWorkspace(homeDir, projectId)?.ref, 'V2');

    // Restore V3 to sha2
    createAnnotatedReleaseTag(repoDir, { releaseId: 'V3', projectId, snapshotSha: sha2 });

    // 3. Tag recreated on the SAME SHA (new tag OID) in duringLfs -> RELEASE_STALE
    assert.throws(
      () =>
        switchToRelease({
          homeDir,
          repoDir,
          projectId,
          releaseId: 'V3',
          expectedSnapshotSha: sha2,
          expectedGeneration: gen,
          hooks: {
            duringLfs: () => {
              createAnnotatedReleaseTag(repoDir, {
                releaseId: 'V3',
                projectId,
                snapshotSha: sha2,
                extraMessage: 'Recreated V3',
              });
            },
          },
        }),
      /RELEASE_STALE/,
    );
    assert.equal(readActiveWorkspace(homeDir, projectId)?.ref, 'V2');

    // 4. Deleted tag -> RELEASE_STALE
    git(repoDir, ['tag', '-d', 'V3']);
    assert.throws(
      () =>
        switchToRelease({
          homeDir,
          repoDir,
          projectId,
          releaseId: 'V3',
          expectedSnapshotSha: sha2,
          expectedGeneration: gen,
        }),
      /RELEASE_STALE/,
    );

    // 5. Tag from another project -> RELEASE_STALE
    createAnnotatedReleaseTag(repoDir, {
      releaseId: 'V4',
      projectId: 'other-project',
      snapshotSha: sha2,
    });
    assert.throws(
      () =>
        switchToRelease({
          homeDir,
          repoDir,
          projectId,
          releaseId: 'V4',
          expectedSnapshotSha: sha2,
          expectedGeneration: gen,
        }),
      /RELEASE_STALE/,
    );

    // 6. Branch named V2 pointing elsewhere -> switching still lands on tag V2's SHA
    git(repoDir, ['branch', 'V2', sha2]);
    const recV2Again = switchToRelease({
      homeDir,
      repoDir,
      projectId,
      releaseId: 'V2',
      expectedSnapshotSha: sha1,
      expectedGeneration: gen,
    });
    assert.equal(recV2Again.snapshotSha, sha1);
    assert.equal(git(recV2Again.worktreeDir, ['rev-parse', 'HEAD']), sha1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T2: V6 and V2 on same SHA reuse worktreeDir and resolveCurrentView marks only chosen release', () => {
  const { root, repoDir, homeDir, sha1 } = setupRepo();
  const projectId = 'proj-same-sha';
  try {
    createAnnotatedReleaseTag(repoDir, { releaseId: 'V2', projectId, snapshotSha: sha1 });
    createAnnotatedReleaseTag(repoDir, { releaseId: 'V6', projectId, snapshotSha: sha1 });
    const gen = readGeneration(homeDir, projectId);

    const recV2 = switchToRelease({
      homeDir,
      repoDir,
      projectId,
      releaseId: 'V2',
      expectedSnapshotSha: sha1,
      expectedGeneration: gen,
    });
    const recV6 = switchToRelease({
      homeDir,
      repoDir,
      projectId,
      releaseId: 'V6',
      expectedSnapshotSha: sha1,
      expectedGeneration: gen,
    });

    assert.equal(recV6.worktreeDir, recV2.worktreeDir);
    const nodes = [
      { releaseId: 'V2', snapshotSha: sha1 },
      { releaseId: 'V6', snapshotSha: sha1 },
    ];
    assert.deepEqual(resolveCurrentView(nodes, recV6, projectId), {
      kind: 'release',
      releaseId: 'V6',
      snapshotSha: sha1,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T2: fault switch:active-write keeps old record and leaves no unfinished op', () => {
  const { root, repoDir, homeDir, sha1, sha2 } = setupRepo();
  const projectId = 'proj-fault-write';
  try {
    createAnnotatedReleaseTag(repoDir, { releaseId: 'V2', projectId, snapshotSha: sha1 });
    createAnnotatedReleaseTag(repoDir, { releaseId: 'V3', projectId, snapshotSha: sha2 });
    const gen = readGeneration(homeDir, projectId);

    switchToRelease({
      homeDir,
      repoDir,
      projectId,
      releaseId: 'V2',
      expectedSnapshotSha: sha1,
      expectedGeneration: gen,
    });

    assert.throws(
      () =>
        switchToRelease({
          homeDir,
          repoDir,
          projectId,
          releaseId: 'V3',
          expectedSnapshotSha: sha2,
          expectedGeneration: gen,
          env: { ...process.env, VF_TEST_FAULT: 'switch:active-write' },
        }),
      /switch:active-write/,
    );
    assert.equal(readActiveWorkspace(homeDir, projectId)?.ref, 'V2');
    assert.equal(readUnfinishedOps(homeDir, projectId).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T2: fault switch:completed-log returns 500 committed:true and blocks next switch including same SHA', async () => {
  const { root, repoDir, homeDir, sha1 } = setupRepo();
  const projectId = 'proj-fault-log';
  try {
    createAnnotatedReleaseTag(repoDir, { releaseId: 'V2', projectId, snapshotSha: sha1 });
    createAnnotatedReleaseTag(repoDir, { releaseId: 'V6', projectId, snapshotSha: sha1 });
    const gen = readGeneration(homeDir, projectId);

    let thrown: unknown = null;
    try {
      switchToRelease({
        homeDir,
        repoDir,
        projectId,
        releaseId: 'V2',
        expectedSnapshotSha: sha1,
        expectedGeneration: gen,
        env: { ...process.env, VF_TEST_FAULT: 'switch:completed-log' },
      });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown instanceof SwitchCommittedLogError);
    assert.equal(readActiveWorkspace(homeDir, projectId)?.ref, 'V2');
    assert.equal(readUnfinishedOps(homeDir, projectId).length, 1);

    // Repeat attempt on same SHA (V6) must still be blocked with OP_INTERRUPTED
    assert.throws(
      () =>
        switchToRelease({
          homeDir,
          repoDir,
          projectId,
          releaseId: 'V6',
          expectedSnapshotSha: sha1,
          expectedGeneration: gen,
        }),
      /OP_INTERRUPTED/,
    );

    // HTTP endpoint maps fault to 500 committed:true
    const root2 = makeTempDir('vf-v056-http-fault-');
    const repo2 = path.join(root2, 'repo');
    const home2 = path.join(root2, 'home');
    fs.mkdirSync(repo2, { recursive: true });
    git(repo2, ['init', '-b', 'main']);
    git(repo2, ['config', 'user.name', 'Test']);
    git(repo2, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo2, 'a.txt'), 'one\n');
    git(repo2, ['add', '.']);
    git(repo2, ['commit', '-m', 'c1']);
    const sha2 = git(repo2, ['rev-parse', 'HEAD']);
    createAnnotatedReleaseTag(repo2, { releaseId: 'V2', projectId, snapshotSha: sha2 });
    const srv = await startLocalServer({
      homeDir: home2,
      repoDir: repo2,
      projectId,
      env: { ...process.env, VF_TEST_FAULT: 'switch:completed-log' },
    });
    try {
      const res = await fetch(`${srv.url}/api/releases/switch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.url },
        body: JSON.stringify({
          releaseId: 'V2',
          expectedSnapshotSha: sha2,
          expectedGeneration: readGeneration(home2, projectId),
        }),
      });
      assert.equal(res.status, 500);
      const body = (await res.json()) as { committed: boolean; code: string };
      assert.equal(body.committed, true);
      assert.equal(body.code, 'SWITCH_COMMITTED_LOG_FAILED');
    } finally {
      await srv.close();
      fs.rmSync(root2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T2: HTTP body validation rejects disallowed keys, bad fields, wrong Origin, and >4KB body', async () => {
  const { root, repoDir, homeDir } = setupRepo();
  const srv = await startLocalServer({ homeDir, repoDir, projectId: 'proj-val' });
  try {
    const post = (body: string, headers: Record<string, string> = {}) =>
      fetch(`${srv.url}/api/releases/switch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.url, ...headers },
        body,
      });

    // Wrong Origin -> 403
    assert.equal(
      (
        await post(
          JSON.stringify({
            releaseId: 'V2',
            expectedSnapshotSha: 'a'.repeat(40),
            expectedGeneration: 1,
          }),
          { Origin: 'http://evil.example' },
        )
      ).status,
      403,
    );

    // Missing Origin -> 403
    assert.equal(
      (
        await fetch(`${srv.url}/api/releases/switch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            releaseId: 'V2',
            expectedSnapshotSha: 'a'.repeat(40),
            expectedGeneration: 1,
          }),
        })
      ).status,
      403,
    );

    // Disallowed keys / missing keys -> 400
    assert.equal(
      (
        await post(
          JSON.stringify({
            releaseId: 'V2',
            expectedSnapshotSha: 'a'.repeat(40),
            expectedGeneration: 1,
            at: 'HEAD',
          }),
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await post(
          JSON.stringify({
            releaseId: 'V2',
            expectedSnapshotSha: 'a'.repeat(40),
          }),
        )
      ).status,
      400,
    );

    // Malformed releaseId, short SHA, non-integer generation -> 400
    assert.equal(
      (
        await post(
          JSON.stringify({
            releaseId: 'V0',
            expectedSnapshotSha: 'a'.repeat(40),
            expectedGeneration: 1,
          }),
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await post(
          JSON.stringify({
            releaseId: 'V2',
            expectedSnapshotSha: 'abc123',
            expectedGeneration: 1,
          }),
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await post(
          JSON.stringify({
            releaseId: 'V2',
            expectedSnapshotSha: 'a'.repeat(40),
            expectedGeneration: 1.5,
          }),
        )
      ).status,
      400,
    );

    // Oversized body (> 4 KB) -> 400
    const huge = JSON.stringify({
      releaseId: 'V2',
      expectedSnapshotSha: 'a'.repeat(40),
      expectedGeneration: 1,
      pad: 'x'.repeat(5000),
    });
    assert.equal((await post(huge)).status, 400);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T1: GET /api/releases/graph mermaid matches vf releases --mermaid, includes commit summaries, and is read-only', async () => {
  const { root, repoDir, homeDir, sha1 } = setupRepo();
  const projectId = 'proj-graph';
  try {
    createAnnotatedReleaseTag(repoDir, { releaseId: 'V2', projectId, snapshotSha: sha1 });
    const beforeRefs = git(repoDir, ['show-ref']);
    const beforeHead = git(repoDir, ['rev-parse', 'HEAD']);
    const beforeStatus = git(repoDir, ['status', '--short']);

    const cliMermaid = execFileSync(
      process.execPath,
      [path.resolve('dist/cli.js'), 'releases', '--repo', repoDir, '--project', projectId, '--mermaid'],
      { encoding: 'utf8' },
    );

    const srv = await startLocalServer({ homeDir, repoDir, projectId });
    try {
      const res = await fetch(`${srv.url}/api/releases/graph`);
      assert.equal(res.status, 200);
      const data = (await res.json()) as {
        mermaid: string;
        nodes: Array<{ releaseId: string; snapshotSha: string; subject: string; committedAt: string }>;
      };
      assert.equal(data.mermaid, cliMermaid);
      assert.equal(data.nodes.length, 1);
      assert.equal(data.nodes[0]?.releaseId, 'V2');
      assert.equal(data.nodes[0]?.snapshotSha, sha1);
      assert.equal(data.nodes[0]?.subject, 'first snapshot');
      assert.ok(Number.isFinite(Date.parse(data.nodes[0]?.committedAt ?? '')));
    } finally {
      await srv.close();
    }

    assert.equal(git(repoDir, ['show-ref']), beforeRefs);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), beforeHead);
    assert.equal(git(repoDir, ['status', '--short']), beforeStatus);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
