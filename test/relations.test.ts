import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import {
  buildReleaseGraph,
  compareNatural,
  toMermaidReleaseGraph,
} from '../src/git/relations.js';
import { VideoFlowError } from '../src/errors.js';

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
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

  it('linear V1..V3 annotated tags produce expected ancestry edges and Mermaid', () => {
    const dir = makeTempRepo();
    try {
      git(dir, ['tag', '-a', 'V1', '-m', 'V1']);
      fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
      git(dir, ['add', 'a.txt']);
      git(dir, ['commit', '-m', 'c2']);
      git(dir, ['tag', '-a', 'V2', '-m', 'V2']);
      fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
      git(dir, ['add', 'b.txt']);
      git(dir, ['commit', '-m', 'c3']);
      git(dir, ['tag', '-a', 'V3', '-m', 'V3']);

      const g = buildReleaseGraph(dir);
      assert.deepEqual(
        g.nodes.map((n) => n.tag),
        ['V1', 'V2', 'V3'],
      );
      assert.deepEqual(g.ancestryEdges, [
        { from: 'n0', to: 'n1' },
        { from: 'n1', to: 'n2' },
      ]);
      const mermaid = toMermaidReleaseGraph(g);
      assert.match(mermaid, /n0\["V1"\]/);
      assert.match(mermaid, /n0 --> n1/);
      assert.match(mermaid, /n1 --> n2/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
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
