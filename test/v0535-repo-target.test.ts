import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const CLI = path.resolve('dist/cli.js');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo(prefix = 'vf-v0535-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'beta\n');
  git(dir, ['add', 'a.txt', 'sub/b.txt']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function runCli(args: string[], cwd: string, env?: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      env: env ?? process.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
    };
  }
}

function repoState(repo: string): { refs: string; status: string; journalExists: boolean } {
  const refs = git(repo, ['show-ref']);
  const status = git(repo, ['status', '--porcelain']);
  const journalDir = path.join(repo, '.git', 'videoflow');
  return { refs, status, journalExists: fs.existsSync(journalDir) };
}

function makePlanFile(dir: string, headSha: string): string {
  const p = path.join(dir, 'plan.json');
  fs.writeFileSync(
    p,
    JSON.stringify({
      requestId: '11111111-1111-4111-8111-111111111111',
      baseSha: headSha,
      message: 'plan save',
      items: [],
      drops: [],
    }),
  );
  return p;
}

function serveOnce(cwd: string, extraArgs: string[] = []): Promise<{ url: string; exitCode: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'serve', '--port', '0', ...extraArgs], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, 5000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.includes('\n')) {
        clearTimeout(timer);
        child.kill('SIGTERM');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ url: stdout.trim(), exitCode: code, stderr });
    });
  });
}

describe('v0.5.35 T1: repository selection', () => {
  it('implicit repo works at worktree root and linked worktree root, rejects subdir and non-repo', async () => {
    const root = makeTempRepo();
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v0535-wt-'));
    const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v0535-norepo-'));
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v0535-bin-'));
    const marker = path.join(binDir, 'cloudflared-called');
    const fakeCloudflared = path.join(binDir, 'cloudflared');
    fs.writeFileSync(
      fakeCloudflared,
      `#!/bin/sh\necho "$@" >> "${marker}"\nexit 1\n`,
      { mode: 0o755 },
    );
    const shareEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` };

    try {
      git(root, ['worktree', 'add', '-b', 'wt', wt]);
      const subdir = path.join(root, 'sub');
      const headSha = git(root, ['rev-parse', 'HEAD']);
      const planRoot = makePlanFile(root, headSha);

      // root: serve, releases, release, save --paths, save --plan, doctor
      const serveRoot = await serveOnce(root);
      assert.match(serveRoot.url, /^http:\/\/127\.0\.0\.1:\d+/);

      const relImplicit = runCli(['releases', '--json'], root);
      const relExplicit = runCli(['releases', '--repo', '.', '--json'], root);
      assert.equal(relImplicit.status, 0);
      assert.equal(relImplicit.stdout, relExplicit.stdout);

      const docImplicit = runCli(['doctor', '--json'], root);
      const docExplicit = runCli(['doctor', '--repo', '.', '--json'], root);
      assert.equal(docImplicit.status, docExplicit.status);
      assert.equal(docImplicit.stdout, docExplicit.stdout);

      const saveNoChange = runCli(['save', '--paths', 'a.txt', '--json'], root);
      assert.equal(saveNoChange.status, 0);
      assert.equal((JSON.parse(saveNoChange.stdout) as { status: string }).status, 'no_change');

      // save --plan at root
      const savePlan = runCli(['save', '--plan', planRoot, '--json'], root);
      assert.equal(savePlan.status, 4); // empty plan validation after resolving root or before

      // release no-args at root reports missing --sha (pure validation first)
      const relNoArgs = runCli(['release'], root);
      assert.equal(relNoArgs.status, 4);
      assert.match(relNoArgs.stderr, /--sha/);

      // release valid at root
      const relTag = runCli(['release', '--sha', headSha, '--tag', 'V1', '-m', 'ok', '--json'], root);
      assert.equal(relTag.status, 0);

      // share at root runs with non-TTY or exits cleanly before/after cloudflared
      const shareRoot = runCli(['share'], root, shareEnv);
      assert.notEqual(shareRoot.stderr, '');
      assert.doesNotMatch(shareRoot.stderr, /NOT_WORKTREE_ROOT/);

      // linked worktree root
      const serveWt = await serveOnce(wt);
      assert.match(serveWt.url, /^http:\/\/127\.0\.0\.1:\d+/);
      const relWt = runCli(['releases', '--json'], wt);
      assert.equal(relWt.status, 0);

      // subdir and non-repo: must fail with NOT_WORKTREE_ROOT and leave state unchanged
      const beforeSub = repoState(root);
      for (const cwd of [subdir, nonRepo]) {
        for (const args of [
          ['serve', '--port', '0'],
          ['share'],
          ['save', '--paths', 'a.txt'],
          ['save', '--plan', planRoot],
          ['releases', '--json'],
          ['release', '--sha', headSha, '--tag', 'V2', '-m', 'no'],
        ]) {
          const r = runCli(args, cwd, shareEnv);
          assert.equal(r.status, 4, `Expected exit 4 for ${args.join(' ')} in ${cwd}, got ${r.status}`);
          assert.match(r.stderr, /NOT_WORKTREE_ROOT/);
        }
        // doctor still works without root check
        const doc = runCli(['doctor', '--json'], cwd);
        assert.notEqual(doc.stderr.includes('NOT_WORKTREE_ROOT'), true);
      }
      assert.deepEqual(repoState(root), beforeSub);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(wt, { recursive: true, force: true });
      fs.rmSync(nonRepo, { recursive: true, force: true });
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('init implicit behavior and explicit --repo edge cases', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v0535-init-'));
    const repo = makeTempRepo('vf-v0535-edge-');
    try {
      // bare init -> exit 4, no .git created
      const bareInit = runCli(['init'], dir);
      assert.equal(bareInit.status, 4);
      assert.match(bareInit.stderr, /--repo/);
      assert.equal(fs.existsSync(path.join(dir, '.git')), false);

      // init --dry-run without --repo leaves dir unchanged
      const dryInit = runCli(['init', '--dry-run', '--json'], dir);
      assert.equal(dryInit.status, 0);
      assert.equal(fs.existsSync(path.join(dir, '.git')), false);

      // trailing --repo
      const trailing = runCli(['releases', '--repo'], repo);
      assert.equal(trailing.status, 4);

      // empty --repo ""
      const emptyRepo = runCli(['releases', '--repo', ''], repo);
      assert.equal(emptyRepo.status, 4);
      assert.match(emptyRepo.stderr, /Missing required --repo/);

      // --repo --dry-run rejected as INVALID_REPO, no --dry-run dir created
      const dashRepo = runCli(['init', '--repo', '--dry-run'], dir);
      assert.equal(dashRepo.status, 4);
      assert.match(dashRepo.stderr, /--repo \.\/-name/);
      assert.equal(fs.existsSync(path.join(dir, '--dry-run')), false);

      // --repo ./-project accepted as explicit path
      const dashDir = path.join(dir, '-project');
      fs.mkdirSync(dashDir, { recursive: true });
      const initDash = runCli(['init', '--repo', './-project', '--dry-run', '--json'], dir);
      assert.equal(initDash.status, 0);

      // save --paths a.txt -- --repo saves a file literally named --repo
      fs.writeFileSync(path.join(repo, '--repo'), 'literal\n');
      const saveLiteral = runCli(['save', '--paths', 'a.txt', '--', '--repo'], repo);
      assert.equal(saveLiteral.status, 0);
      const changed = git(repo, ['show', '--name-only', '--format=', 'HEAD']);
      assert.match(changed, /--repo/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
