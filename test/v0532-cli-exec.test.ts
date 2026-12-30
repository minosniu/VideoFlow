import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = process.cwd();
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
const { checkCliEntry } = (await import(
  pathToFileURL(path.join(REPO_ROOT, 'scripts', 'release', 'check-pack.mjs')).href
)) as { checkCliEntry: (cwd?: string) => void };

test('built dist/cli.js has exact shebang, 0755 mode on POSIX, and runs directly and via symlink', () => {
  const cliPath = path.join(REPO_ROOT, 'dist', 'cli.js');
  const stat = fs.lstatSync(cliPath);
  assert.equal(stat.isFile(), true);

  const head = fs.readFileSync(cliPath).subarray(0, 20).toString('utf8');
  assert.equal(head, '#!/usr/bin/env node\n');

  checkCliEntry(REPO_ROOT);

  if (process.platform === 'win32') {
    const out = execFileSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' }).trim();
    assert.equal(out, PKG.version);
    return;
  }

  assert.equal(stat.mode & 0o777, 0o755);

  const direct = execFileSync(cliPath, ['--version'], { encoding: 'utf8' }).trim();
  assert.equal(direct, PKG.version);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-cli-symlink-'));
  try {
    const linkPath = path.join(tmp, 'vf');
    fs.symlinkSync(cliPath, linkPath);
    const viaLink = execFileSync(linkPath, ['--version'], { encoding: 'utf8' }).trim();
    assert.equal(viaLink, PKG.version);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkCliEntry rejects damaged shebang and wrong POSIX modes without repairing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-cli-check-'));
  try {
    const distDir = path.join(tmp, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    const cliPath = path.join(distDir, 'cli.js');

    // Damaged shebang
    fs.writeFileSync(cliPath, '#!/usr/bin/node\nconsole.log(1);\n', 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(cliPath, 0o755);
    assert.throws(() => checkCliEntry(tmp), /shebang/i);

    // Correct shebang, wrong modes on POSIX
    if (process.platform !== 'win32') {
      fs.writeFileSync(cliPath, '#!/usr/bin/env node\nconsole.log(1);\n', 'utf8');
      fs.chmodSync(cliPath, 0o644);
      assert.throws(() => checkCliEntry(tmp), /0755/);
      assert.equal(fs.lstatSync(cliPath).mode & 0o777, 0o644);

      fs.chmodSync(cliPath, 0o744);
      assert.throws(() => checkCliEntry(tmp), /0755/);
      assert.equal(fs.lstatSync(cliPath).mode & 0o777, 0o744);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
