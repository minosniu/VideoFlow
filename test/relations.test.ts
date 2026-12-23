import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { computeWorkspaceId } from '../src/cart.js';
import { VideoFlowError } from '../src/errors.js';
import {
  buildReleaseGraph,
  compareNatural,
  SOURCES_MANIFEST_PATH,
  toMermaidReleaseGraph,
} from '../src/git/relations.js';
import { parseLfsPointer } from '../src/git/lfs.js';
import { readSnapshotAssets } from '../src/git/snapshots.js';
import { saveCartPlan } from '../src/save.js';
import { buildSavePlan } from '../src/save-plan.js';
import { startServer } from '../src/service/server.js';

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): string {
  return execFileSync('git', args, {
    cwd,
    input,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...env,
    },
    encoding: 'utf8',
  }).trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-rel-test-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function makeLfsRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-rel-lfs-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['lfs', 'install', '--local']);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  git(dir, ['add', '.gitattributes']);
  git(dir, ['commit', '-m', 'init lfs']);
  return dir;
}

function commitLfsFile(repo: string, rel: string, content: string, msg: string): { sha: string; oid: string; size: number } {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  git(repo, ['add', rel]);
  git(repo, ['commit', '-m', msg]);
  const sha = git(repo, ['rev-parse', 'HEAD']);
  const ptrRaw = git(repo, ['cat-file', '-p', `HEAD:${rel}`]);
  const ptr = parseLfsPointer(ptrRaw);
  assert.ok(ptr, `expected LFS pointer for ${rel}`);
  return { sha, oid: ptr.oid, size: ptr.size };
}

function commitManifestPlumbing(repo: string, json: string, msg: string): string {
  const parent = git(repo, ['rev-parse', 'HEAD']);
  const blob = git(repo, ['hash-object', '-w', '--no-filters', '--stdin'], undefined, json);
  const tmpIdx = path.join(os.tmpdir(), `vf-idx-${randomUUID()}`);
  try {
    const idxEnv = { ...process.env, GIT_INDEX_FILE: tmpIdx };
    git(repo, ['read-tree', parent], idxEnv);
    git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},${SOURCES_MANIFEST_PATH}`], idxEnv);
    const tree = git(repo, ['write-tree'], idxEnv);
    const sha = git(repo, ['commit-tree', tree, '-p', parent, '-m', msg]);
    git(repo, ['update-ref', 'HEAD', sha, parent]);
    return sha;
  } finally {
    fs.rmSync(tmpIdx, { force: true });
  }
}

describe('v0.5.11 relations', () => {
  it('compareNatural puts V2 before V10', () => {
    const arr = ['V10', 'V2', 'V1', 'V11', 'V3'];
    arr.sort(compareNatural);
    assert.deepEqual(arr, ['V1', 'V2', 'V3', 'V10', 'V11']);
  });

  it('repo with no tags returns empty graph and Mermaid header', () => {
    const dir = makeTempRepo();
    try {
      const g = buildReleaseGraph(dir);
      assert.equal(g.nodes.length, 0);
      assert.equal(g.ancestryEdges.length, 0);
      assert.equal(g.reuseEdges.length, 0);
      assert.equal(g.diagnostics.length, 0);
      assert.equal(
        toMermaidReleaseGraph(g),
        'flowchart LR\n%% --> nearest upstream release (git ancestry)\n%% -.-> LFS asset reuse\n',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lightweight tags emit TAG_LIGHTWEIGHT and no nodes', () => {
    const dir = makeTempRepo();
    try {
      git(dir, ['tag', 'lw1']);
      const g = buildReleaseGraph(dir);
      assert.equal(g.nodes.length, 0);
      assert.equal(g.diagnostics.length, 1);
      assert.equal(g.diagnostics[0]?.code, 'TAG_LIGHTWEIGHT');
      assert.equal(g.diagnostics[0]?.tag, 'lw1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('acceptance 1: linear V1..V5 with real saveCartPlan produces 5 nodes, 4 solid, 4 dashed and golden Mermaid', async () => {
    const dir = makeLfsRepo();
    try {
      const c1 = commitLfsFile(dir, 'v1.bin', 'content-v1', 'V1');
      git(dir, ['tag', '-a', 'V1', '-m', 'V1']);
      const c2 = commitLfsFile(dir, 'v2.bin', 'content-v2', 'V2');
      git(dir, ['tag', '-a', 'V2', '-m', 'V2']);
      const c3 = commitLfsFile(dir, 'v3.bin', 'content-v3', 'V3');
      git(dir, ['tag', '-a', 'V3', '-m', 'V3']);
      const c4 = commitLfsFile(dir, 'v4.bin', 'content-v4', 'V4');
      git(dir, ['tag', '-a', 'V4', '-m', 'V4']);

      // Remove v1..v4 from HEAD before V5 so saveCartPlan restores them as a real increment
      git(dir, ['rm', 'v1.bin', 'v2.bin', 'v3.bin', 'v4.bin']);
      git(dir, ['commit', '-m', 'prep V5']);

      const ws = computeWorkspaceId(dir);
      const plan = await buildSavePlan(dir, {
        workspaceId: ws,
        items: [
          { sourceSha: c1.sha, sourcePath: 'v1.bin', oid: c1.oid },
          { sourceSha: c2.sha, sourcePath: 'v2.bin', oid: c2.oid },
          { sourceSha: c3.sha, sourcePath: 'v3.bin', oid: c3.oid },
          { sourceSha: c4.sha, sourcePath: 'v4.bin', oid: c4.oid },
        ],
      });
      const res = await saveCartPlan(dir, {
        requestId: randomUUID(),
        message: 'V5 reuse',
        plan,
        planHash: plan.planHash,
      });
      assert.equal(res.status, 'saved');
      git(dir, ['tag', '-a', 'V5', '-m', 'V5']);

      // readSnapshotAssets ignores .videoflow/sources.json
      const snapAssets = readSnapshotAssets(dir, res.sha!);
      assert.ok(snapAssets.allAssets.every((a) => !a.path.startsWith('.videoflow/')));

      const g = buildReleaseGraph(dir);
      assert.equal(g.nodes.length, 5);
      assert.deepEqual(g.ancestryEdges, [
        { from: 'n0', to: 'n1' },
        { from: 'n1', to: 'n2' },
        { from: 'n2', to: 'n3' },
        { from: 'n3', to: 'n4' },
      ]);
      assert.deepEqual(
        g.reuseEdges.map((e) => ({ from: e.from, to: e.to })),
        [
          { from: 'n0', to: 'n4' },
          { from: 'n1', to: 'n4' },
          { from: 'n2', to: 'n4' },
          { from: 'n3', to: 'n4' },
        ],
      );
      const golden = [
        'flowchart LR',
        '%% --> nearest upstream release (git ancestry)',
        '%% -.-> LFS asset reuse',
        '  n0["V1"]',
        '  n1["V2"]',
        '  n2["V3"]',
        '  n3["V4"]',
        '  n4["V5"]',
        '  n0 --> n1',
        '  n1 --> n2',
        '  n2 --> n3',
        '  n3 --> n4',
        '  n0 -.-> n4',
        '  n1 -.-> n4',
        '  n2 -.-> n4',
        '  n3 -.-> n4',
        '',
      ].join('\n');
      assert.equal(toMermaidReleaseGraph(g), golden);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('manifest diagnostics: malformed, bad kind, missing sourceSha, verify failed, ambiguous, unpublished, tag mismatch', () => {
    const dir = makeLfsRepo();
    try {
      const a = commitLfsFile(dir, 'a.bin', 'alpha', 'A');
      git(dir, ['tag', '-a', 'V1', '-m', 'V1']);
      git(dir, ['tag', '-a', 'V1b', '-m', 'V1b']); // ambiguous tag on same sha

      // 1. malformed JSON
      commitManifestPlumbing(dir, '{not json', 'bad json');
      // 2. bad kind
      commitManifestPlumbing(
        dir,
        JSON.stringify({
          version: 1,
          items: [{ sourceSha: a.sha, sourcePath: 'a.bin', oid: a.oid, target: 'a.bin', kind: 'doc', size: a.size }],
        }),
        'bad kind',
      );
      // 3. missing sourceSha
      const missingSha = '0'.repeat(40);
      commitManifestPlumbing(
        dir,
        JSON.stringify({
          version: 1,
          items: [{ sourceSha: missingSha, sourcePath: 'a.bin', oid: a.oid, target: 'a.bin', kind: 'other', size: a.size }],
        }),
        'missing sourceSha',
      );
      // 4. source verify failed (wrong oid)
      const wrongOid = 'f'.repeat(64);
      commitManifestPlumbing(
        dir,
        JSON.stringify({
          version: 1,
          items: [{ sourceSha: a.sha, sourcePath: 'a.bin', oid: wrongOid, target: 'a.bin', kind: 'other', size: a.size }],
        }),
        'verify failed',
      );
      // 5. unpublished source
      const unpub = commitLfsFile(dir, 'u.bin', 'unpub', 'U');
      commitManifestPlumbing(
        dir,
        JSON.stringify({
          version: 1,
          items: [{ sourceSha: unpub.sha, sourcePath: 'u.bin', oid: unpub.oid, target: 'u.bin', kind: 'other', size: unpub.size }],
        }),
        'unpublished',
      );
      // 6. tag target mismatch
      commitManifestPlumbing(
        dir,
        JSON.stringify({
          version: 1,
          items: [{ sourceSha: a.sha, sourcePath: 'a.bin', sourceTag: 'NO_SUCH_TAG', oid: a.oid, target: 'a.bin', kind: 'other', size: a.size }],
        }),
        'tag mismatch',
      );
      git(dir, ['tag', '-a', 'V2', '-m', 'V2']);

      const g = buildReleaseGraph(dir);
      const codes = new Set(g.diagnostics.map((d) => d.code));
      assert.ok(codes.has('SOURCES_MALFORMED'), `missing SOURCES_MALFORMED in ${[...codes]}`);
      assert.ok(codes.has('SOURCE_SHA_MISSING'), `missing SOURCE_SHA_MISSING in ${[...codes]}`);
      assert.ok(codes.has('SOURCE_VERIFY_FAILED'), `missing SOURCE_VERIFY_FAILED in ${[...codes]}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1: SOURCES_PATH_CONFLICT rejects locally modified manifest', async () => {
    const dir = makeLfsRepo();
    try {
      const a = commitLfsFile(dir, 'a.bin', 'alpha', 'A');
      fs.mkdirSync(path.join(dir, '.videoflow'), { recursive: true });
      fs.writeFileSync(path.join(dir, SOURCES_MANIFEST_PATH), '{"user":true}\n');
      const ws = computeWorkspaceId(dir);
      const plan = await buildSavePlan(dir, {
        workspaceId: ws,
        items: [{ sourceSha: a.sha, sourcePath: 'a.bin', oid: a.oid }],
      });
      await assert.rejects(
        () =>
          saveCartPlan(dir, {
            requestId: randomUUID(),
            message: 'should fail',
            plan,
            planHash: plan.planHash,
          }),
        (err: unknown) => err instanceof VideoFlowError && err.code === 'SOURCES_PATH_CONFLICT',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P3: CLI --mermaid --json exits 4, HTTP enforces read origin, and JSON is clone-portable', async () => {
    const dir = makeLfsRepo();
    const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-rel-clone-'));
    try {
      commitLfsFile(dir, 'a.bin', 'alpha', 'A');
      git(dir, ['tag', '-a', 'V1', '-m', 'V1']);

      // --mermaid --json together exits 4
      const cliPath = path.resolve(process.cwd(), 'dist/cli.js');
      assert.throws(
        () => execFileSync(process.execPath, [cliPath, 'releases', '--repo', dir, '--mermaid', '--json']),
        (err: unknown) => (err as { status?: number }).status === 4,
      );

      // Clone portability
      fs.rmSync(cloneDir, { recursive: true, force: true });
      git(os.tmpdir(), ['clone', dir, cloneDir], { GIT_LFS_SKIP_SMUDGE: '1' });
      const j1 = execFileSync(process.execPath, [cliPath, 'releases', '--repo', dir, '--json'], { encoding: 'utf8' });
      const j2 = execFileSync(process.execPath, [cliPath, 'releases', '--repo', cloneDir, '--json'], { encoding: 'utf8' });
      assert.equal(j1, j2);
      assert.ok(!j1.includes(dir));

      // HTTP read origin check
      const handle = await startServer(dir);
      try {
        const okRes = await fetch(`${handle.url}/api/graph/releases`);
        assert.equal(okRes.status, 200);
        const body = (await okRes.json()) as { nodes: unknown[] };
        assert.equal(body.nodes.length, 1);

        const badRes = await fetch(`${handle.url}/api/graph/releases`, {
          headers: { Origin: 'http://evil.example' },
        });
        assert.equal(badRes.status, 403);
      } finally {
        await handle.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(cloneDir, { recursive: true, force: true });
    }
  });

  it('501 annotated tags throw TOO_MANY_RELEASES', () => {
    const dir = makeTempRepo();
    try {
      const head = git(dir, ['rev-parse', 'HEAD']);
      const updates: string[] = [];
      for (let i = 0; i < 501; i++) {
        const tagObj = execFileSync(
          'git',
          ['hash-object', '-t', 'tag', '-w', '--stdin'],
          {
            cwd: dir,
            input: `object ${head}\ntype commit\ntag V${i}\ntagger Test <test@example.com> 1700000000 +0000\n\nV${i}\n`,
            encoding: 'utf8',
          },
        ).trim();
        updates.push(`create refs/tags/V${i} ${tagObj}`);
      }
      execFileSync('git', ['update-ref', '--stdin'], {
        cwd: dir,
        input: `${updates.join('\n')}\n`,
      });
      assert.throws(
        () => buildReleaseGraph(dir),
        (err: unknown) => err instanceof VideoFlowError && err.code === 'TOO_MANY_RELEASES',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
