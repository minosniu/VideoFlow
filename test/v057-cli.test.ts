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

  it('blocks vf save when spentMillionths + reservedMillionths exceeds authorized cap', () => {
    const repoDir = initTempGitRepo();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-bhome-'));
    try {
      const nestedDir = path.join(repoDir, 'videoflow', 'receipts', 'run-budget');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, 'op-1.json'),
        JSON.stringify({
          format: 1,
          projectId: 'proj-b',
          runId: 'run-budget',
          opId: 'op-1',
          tool: 'gen',
          inputs: [],
          outputs: [],
          provider: 'openai',
          status: 'succeeded',
          cost: { status: 'known', currency: 'USD', amountMillionths: 1500 },
          actualCost: { status: 'known', currency: 'USD', amountMillionths: 1500 },
          startedAt: '2026-01-01T00:00:00.000Z',
          endedAt: '2026-01-01T00:00:01.000Z',
        }),
        'utf8',
      );
      fs.writeFileSync(path.join(repoDir, 'z.txt'), 'hello\n', 'utf8');
      const res = spawnSync(
        'node',
        [CLI_BIN, 'save', '--repo', repoDir, '--paths', 'z.txt', '--project', 'proj-b', '--budget-cap-millionths', '1000'],
        { encoding: 'utf8', env: { ...process.env, VIDEOFLOW_HOME: homeDir } },
      );
      assert.equal(res.status, 28);
      assert.match(res.stderr, /BUDGET_EXCEEDED/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('blocks vf save when a nested receipt has status timeout', () => {
    const repoDir = initTempGitRepo();
    try {
      const nestedDir = path.join(repoDir, 'videoflow', 'receipts', 'run-to');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, 'op-to.json'),
        JSON.stringify({ receiptId: 'r-to', status: 'timeout' }),
        'utf8',
      );
      fs.writeFileSync(path.join(repoDir, 't.txt'), 'hello\n', 'utf8');
      const res = spawnSync('node', [CLI_BIN, 'save', '--repo', repoDir, '--paths', 't.txt'], {
        encoding: 'utf8',
      });
      assert.equal(res.status, 28);
      assert.match(res.stderr, /RECEIPT_UNSETTLED/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('blocks vf save when a non-local receipt has unknown cost', () => {
    const repoDir = initTempGitRepo();
    try {
      const nestedDir = path.join(repoDir, 'videoflow', 'receipts', 'run-unk');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, 'op-unk.json'),
        JSON.stringify({ receiptId: 'r-unk', status: 'succeeded', provider: 'openai', cost: { status: 'unknown' } }),
        'utf8',
      );
      fs.writeFileSync(path.join(repoDir, 'u.txt'), 'hello\n', 'utf8');
      const res = spawnSync('node', [CLI_BIN, 'save', '--repo', repoDir, '--paths', 'u.txt'], {
        encoding: 'utf8',
      });
      assert.equal(res.status, 28);
      assert.match(res.stderr, /COST_UNKNOWN/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('vf remix pick --cut N maps explicit 1-based cut to JSON Pointer and rejects invalid/out-of-range N', () => {
    const ok = spawnSync('node', [CLI_BIN, 'remix', 'pick', '--cut', '2', '--json'], { encoding: 'utf8' });
    assert.equal(ok.status, 0);
    const parsed = JSON.parse(ok.stdout) as { explicitCut: boolean; cut: number; cutPointer: string };
    assert.equal(parsed.explicitCut, true);
    assert.equal(parsed.cut, 2);
    assert.equal(parsed.cutPointer, '/cuts/1');

    const bad = spawnSync('node', [CLI_BIN, 'remix', 'pick', '--cut', '0'], { encoding: 'utf8' });
    assert.equal(bad.status, 4);

    const repoDir = initTempGitRepo();
    try {
      fs.writeFileSync(
        path.join(repoDir, 'edit_decisions.json'),
        JSON.stringify({ cuts: [{ source: 'a.mp4' }, { source: 'b.mp4' }] }),
        'utf8',
      );
      const inRange = spawnSync('node', [CLI_BIN, 'remix', 'pick', '--repo', repoDir, '--cut', '2', '--json'], {
        encoding: 'utf8',
      });
      assert.equal(inRange.status, 0);
      const oor = spawnSync('node', [CLI_BIN, 'remix', 'pick', '--repo', repoDir, '--cut', '99'], {
        encoding: 'utf8',
      });
      assert.equal(oor.status, 28);
      assert.match(oor.stderr, /CUT_OUT_OF_RANGE/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
