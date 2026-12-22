import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';

const CLI_BIN = path.resolve(process.cwd(), 'dist/cli.js');

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-cli-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('v0.5.7 A2: CLI vf save / show / show --ref / show --asset / show graph', () => {
  it('runs vf save, vf show HEAD, vf show --ref HEAD, vf show --asset, and vf show graph without touching worktree', () => {
    const repoDir = initTempGitRepo();
    try {
      fs.writeFileSync(path.join(repoDir, 'x.txt'), 'hello\n', 'utf8');
      const saveOut = execFileSync(
        'node',
        [CLI_BIN, 'save', '--repo', repoDir, '--paths', 'x.txt', '--message', 'save x'],
        { encoding: 'utf8' },
      );
      assert.match(saveOut, /^saved:/);

      const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' });

      const showHead = execFileSync('node', [CLI_BIN, 'show', 'HEAD', '--repo', repoDir], { encoding: 'utf8' });
      assert.match(showHead, /^snapshot=[0-9a-f]{40}/);

      const showRef = execFileSync('node', [CLI_BIN, 'show', '--ref', 'HEAD', '--repo', repoDir], { encoding: 'utf8' });
      assert.equal(showRef, showHead);

      const showAsset = execFileSync('node', [CLI_BIN, 'show', '--asset', 'x.txt', '--repo', repoDir], {
        encoding: 'utf8',
      });
      assert.match(showAsset, /^asset=x\.txt rows=1/);

      const showGraph = execFileSync('node', [CLI_BIN, 'show', 'graph', '--repo', repoDir], { encoding: 'utf8' });
      assert.match(showGraph, /^nodes=2 edges=1/);

      const statusAfter = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' });
      assert.equal(statusAfter, statusBefore);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('blocks vf save when a nested videoflow/receipts/<runId>/<opId>.json has status started', () => {
    const repoDir = initTempGitRepo();
    try {
      const nestedDir = path.join(repoDir, 'videoflow', 'receipts', 'run-1');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, 'op-1.json'),
        JSON.stringify({ receiptId: 'r-1', status: 'started' }),
        'utf8',
      );
      fs.writeFileSync(path.join(repoDir, 'y.txt'), 'hello\n', 'utf8');
      const res = spawnSync('node', [CLI_BIN, 'save', '--repo', repoDir, '--paths', 'y.txt'], {
        encoding: 'utf8',
      });
      assert.equal(res.status, 28);
      assert.match(res.stderr, /RECEIPT_UNSETTLED/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('blocks vf save when spentMillionths + reservedMillionths exceeds capMillionths', () => {
    const repoDir = initTempGitRepo();
    try {
      const vfDir = path.join(repoDir, 'videoflow');
      fs.mkdirSync(vfDir, { recursive: true });
      fs.writeFileSync(
        path.join(vfDir, 'budget.json'),
        JSON.stringify({ capMillionths: 1000, spentMillionths: 800, reservedMillionths: 300 }),
        'utf8',
      );
      fs.writeFileSync(path.join(repoDir, 'z.txt'), 'hello\n', 'utf8');
      const res = spawnSync('node', [CLI_BIN, 'save', '--repo', repoDir, '--paths', 'z.txt'], {
        encoding: 'utf8',
      });
      assert.equal(res.status, 28);
      assert.match(res.stderr, /BUDGET_EXCEEDED/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
