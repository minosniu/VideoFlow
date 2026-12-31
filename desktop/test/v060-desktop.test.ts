import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildLauncherScript,
  inspectLauncher,
  installLauncher,
  isAppInApplications,
  uninstallLauncher,
} from '../src/cli-installer.js';
import { isLauncherUrl, isLocalOrigin } from '../src/ipc.js';
import { RepoSessionState, validateRepoPath } from '../src/repo-session.js';
import { ShareManager } from '../src/share-manager.js';
import { DesktopStore } from '../src/store.js';

describe('v0.6.0 desktop helpers', () => {
  it('validates launcher URLs and local origins strictly', () => {
    const expected = 'file:///Applications/VideoFlow.app/Contents/Resources/app/ui/launcher.html';
    assert.equal(isLauncherUrl(expected, expected), true);
    assert.equal(isLauncherUrl('https://evil.example/launcher.html', expected), false);
    assert.equal(isLocalOrigin('http://127.0.0.1:43210/api/status', 43210), true);
    assert.equal(isLocalOrigin('http://127.0.0.1:9999/api/status', 43210), false);
    assert.equal(isLocalOrigin('https://trycloudflare.com/', 43210), false);
  });

  it('validates repo paths without falling back to parent directories', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-desktop-repo-'));
    try {
      const repoDir = path.join(tmp, 'repo');
      const subDir = path.join(repoDir, 'sub');
      const filePath = path.join(tmp, 'file.txt');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(filePath, 'hi', 'utf8');
      execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });

      assert.equal(validateRepoPath(filePath).ok, false);
      assert.equal(validateRepoPath(tmp).ok, false);
      assert.equal(validateRepoPath(subDir).ok, false);
      assert.equal(validateRepoPath(repoDir).ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('drops stale generations in RepoSessionState and tracks recents in DesktopStore', () => {
    const state = new RepoSessionState();
    const g1 = state.nextGeneration();
    const g2 = state.nextGeneration();
    assert.equal(state.commitActive(g1, '/tmp/old', 1111), false);
    assert.equal(state.commitActive(g2, '/tmp/new', 2222), true);
    assert.equal(state.getActive()?.port, 2222);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-desktop-store-'));
    try {
      const store = new DesktopStore(tmp);
      const entry = store.addRecent('/tmp/demo-video', 1234);
      assert.equal(entry.name, 'demo-video');
      assert.equal(store.getRecentById(entry.id)?.path, path.resolve('/tmp/demo-video'));
      store.clearRecents();
      assert.equal(store.getRecents().length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('ShareManager tracks single session without storing token', () => {
    const mgr = new ShareManager();
    mgr.beginStart('read-only', 1);
    assert.equal(mgr.markReady(1, 'https://demo.trycloudflare.com', 5000, true), true);
    assert.equal(mgr.getState().active, true);
    assert.equal(mgr.getState().mode, 'read-only');
    assert.equal(mgr.markReady(0, 'https://stale.trycloudflare.com', 5001, false), false);
    mgr.clear(1);
    assert.equal(mgr.getState().active, false);
  });

  it('cli-installer installs, updates, refuses foreign/symlink, and uninstalls safely', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-cli-inst-'));
    try {
      assert.equal(isAppInApplications('/Applications/VideoFlow.app/Contents/MacOS/VideoFlow'), true);
      assert.equal(isAppInApplications('/Users/me/Downloads/VideoFlow.app/Contents/MacOS/VideoFlow'), false);

      const target = path.join(tmp, 'bin', 'vf');
      assert.equal(inspectLauncher(target).status, 'absent');

      const res = installLauncher(target);
      assert.equal(res.action, 'installed');
      assert.equal(inspectLauncher(target).status, 'ok');
      const script = fs.readFileSync(target, 'utf8');
      assert.ok(script.includes('ELECTRON_RUN_AS_NODE=1'));
      assert.ok(script.includes('"$@"'));
      assert.equal(script, buildLauncherScript(target));

      // Uninstall removes managed script
      assert.equal(uninstallLauncher(target).removed, true);
      assert.equal(inspectLauncher(target).status, 'absent');

      // Foreign script refused
      fs.writeFileSync(target, '#!/bin/sh\necho foreign\n', 'utf8');
      assert.equal(inspectLauncher(target).status, 'foreign');
      assert.throws(() => installLauncher(target));
      assert.throws(() => uninstallLauncher(target));
      fs.unlinkSync(target);

      // Symlink refused
      const real = path.join(tmp, 'real');
      fs.writeFileSync(real, 'x', 'utf8');
      fs.symlinkSync(real, target);
      assert.equal(inspectLauncher(target).status, 'symlink');
      assert.throws(() => installLauncher(target));
      assert.throws(() => uninstallLauncher(target));
      fs.unlinkSync(target);

      // npm-installed vf script (symlink or foreign script without marker) refused
      fs.writeFileSync(target, '#!/usr/bin/env node\nconsole.log("npm vf")\n', 'utf8');
      assert.equal(inspectLauncher(target).status, 'foreign');
      assert.throws(() => installLauncher(target));
      assert.throws(() => uninstallLauncher(target));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('validateRepoPath accepts linked worktree and ShareManager invalidates old gen on mode switch', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-worktree-'));
    try {
      const mainRepo = path.join(tmp, 'main');
      const wtRepo = path.join(tmp, 'wt');
      fs.mkdirSync(mainRepo, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo, stdio: 'ignore' });
      fs.writeFileSync(path.join(mainRepo, 'README.md'), 'hi\n', 'utf8');
      execFileSync('git', ['add', 'README.md'], { cwd: mainRepo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, stdio: 'ignore' });
      execFileSync('git', ['worktree', 'add', wtRepo, '-b', 'feature'], { cwd: mainRepo, stdio: 'ignore' });

      assert.equal(validateRepoPath(wtRepo).ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    const mgr = new ShareManager();
    mgr.beginStart('read-only', 1);
    assert.equal(mgr.markReady(1, 'https://ro.trycloudflare.com', 5000, true), true);
    // Mode switch starts a new generation; old gen callbacks are ignored
    mgr.beginStart('write', 2);
    assert.equal(mgr.markReady(1, 'https://old.trycloudflare.com', 5000, true), false);
    assert.equal(mgr.markReady(2, 'https://rw.trycloudflare.com', 5001, false), true);
    assert.equal(mgr.getState().mode, 'write');
    assert.equal('token' in mgr.getState(), false);
  });
});
