import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { doctorExitCode, parseGitVersion, renderDoctorText, runDoctor } from '../src/doctor/index.js';

function git(args: string[], cwd: string) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-doctor-test-'));
  git(['init', '-b', 'main'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test'], dir);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  git(['add', '.gitattributes', 'README.md'], dir);
  git(['commit', '-m', 'init'], dir);
  return dir;
}

describe('v0.5.34 T2: vf doctor', () => {
  it('parses Apple Git version strings', () => {
    const v = parseGitVersion('git version 2.50.1 (Apple Git-155)');
    assert.deepEqual(v, { major: 2, minor: 50, patch: 1, raw: 'git version 2.50.1 (Apple Git-155)' });
  });

  it('passes on a healthy repository with 6 checks and does not modify files', () => {
    const dir = makeTempRepo();
    try {
      const before = fs.statSync(path.join(dir, '.git', 'index')).mtimeMs;
      const report = runDoctor({ repo: dir });
      assert.equal(report.checks.length, 6);
      assert.equal(report.ok, true);
      assert.equal(doctorExitCode(report), 0);
      assert.match(renderDoctorText(report), /pass tools:/);
      const after = fs.statSync(path.join(dir, '.git', 'index')).mtimeMs;
      assert.equal(after, before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns on lock files and fails on non-repo paths', () => {
    const dir = makeTempRepo();
    const notRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-doctor-notrepo-'));
    try {
      fs.writeFileSync(path.join(dir, '.git', 'videoflow-write.lock'), '');
      const report = runDoctor({ repo: dir });
      const locks = report.checks.find((c) => c.id === 'locks');
      assert.equal(locks?.status, 'warn');

      const bad = runDoctor({ repo: notRepo });
      assert.equal(bad.ok, false);
      assert.equal(doctorExitCode(bad), 28);
      assert.equal(bad.checks.find((c) => c.id === 'repo')?.status, 'fail');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(notRepo, { recursive: true, force: true });
    }
  });
});
