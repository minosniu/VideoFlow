import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { saveSnapshot } from '../src/save.js';
import { resolveCommit } from '../src/git/snapshots.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-p3-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'v1\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

describe('Stage 3: --expect-head/--expect-ref and package files', () => {
  it('saveSnapshot enforces expectHead and expectRef', async () => {
    const repo = makeTempRepo();
    try {
      const head = resolveCommit(repo, 'HEAD');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'v2\n');

      // Wrong expectHead -> BASE_CHANGED
      await assert.rejects(
        () => saveSnapshot(repo, { message: 'm', paths: ['a.txt'], expectHead: '0'.repeat(40) }),
        (err: unknown) => (err as { code?: string }).code === 'BASE_CHANGED',
      );
      assert.equal(resolveCommit(repo, 'HEAD'), head);

      // expectRef HEAD while attached -> BASE_CHANGED
      await assert.rejects(
        () => saveSnapshot(repo, { message: 'm', paths: ['a.txt'], expectRef: 'HEAD' }),
        (err: unknown) => (err as { code?: string }).code === 'BASE_CHANGED',
      );

      // Matching expectHead & expectRef -> saved
      const saved = await saveSnapshot(repo, {
        message: 'm',
        paths: ['a.txt'],
        expectHead: head,
        expectRef: 'refs/heads/main',
      });
      assert.equal(saved.status, 'saved');

      // Detached HEAD with --expect-ref refs/heads/main -> BASE_CHANGED
      git(repo, ['checkout', '--detach', head]);
      fs.writeFileSync(path.join(repo, 'a.txt'), 'v3\n');
      await assert.rejects(
        () => saveSnapshot(repo, { message: 'm', paths: ['a.txt'], expectHead: head, expectRef: 'refs/heads/main' }),
        (err: unknown) => (err as { code?: string }).code === 'BASE_CHANGED',
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('CLI rejects --expect-head with --plan (exit 4) and returns exit 30 on mismatch', () => {
    const cli = path.resolve('dist/cli.js');
    const repo = makeTempRepo();
    try {
      const planFile = path.join(repo, 'plan.json');
      fs.writeFileSync(planFile, '{}', 'utf8');

      let code4 = 0;
      try {
        execFileSync(
          process.execPath,
          [cli, 'save', '--repo', repo, '--plan', planFile, '--expect-head', '0'.repeat(40)],
          { stdio: 'pipe' },
        );
      } catch (err) {
        code4 = (err as { status?: number }).status ?? 0;
      }
      assert.equal(code4, 4);

      fs.writeFileSync(path.join(repo, 'a.txt'), 'v2\n');
      let code30 = 0;
      try {
        execFileSync(
          process.execPath,
          [cli, 'save', '--repo', repo, '--paths', 'a.txt', '--expect-head', '0'.repeat(40), '--message', 'm'],
          { stdio: 'pipe' },
        );
      } catch (err) {
        code30 = (err as { status?: number }).status ?? 0;
      }
      assert.equal(code30, 30);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('package.json files includes skills and HELP_TEXT lists new flags', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')) as { files: string[] };
    assert.ok(pkg.files.includes('skills'));

    const help = execFileSync(process.execPath, [path.resolve('dist/cli.js'), '--help'], {
      encoding: 'utf8',
    });
    for (const flag of ['--public-origin', '--read-only', '--expect-head', '--expect-ref']) {
      assert.ok(help.includes(flag), `missing flag in --help: ${flag}`);
    }
  });
});
