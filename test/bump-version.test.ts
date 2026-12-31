import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();
const SCRIPT = path.join(ROOT, 'scripts', 'release', 'bump-version.mjs');

interface BumpModule {
  VERSION_RE: RegExp;
  parseVersion: (s: string) => { major: number; minor: number; patch: number; rc: number | null };
  compareVersions: (a: string, b: string) => number;
  bumpVersion: (opts: { cwd: string; version: string }) => {
    changed: boolean;
    from: string;
    to: string;
  };
}

function makeFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-bump-version-'));
  fs.mkdirSync(path.join(dir, 'src', 'gui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'desktop'), { recursive: true });
  for (const rel of [
    'package.json',
    'package-lock.json',
    path.join('desktop', 'package.json'),
    path.join('desktop', 'package-lock.json'),
    path.join('src', 'gui', 'index.html'),
  ]) {
    fs.copyFileSync(path.join(ROOT, rel), path.join(dir, rel));
  }
  return dir;
}

function readAll(dir: string): {
  pkg: string;
  lock: string;
  desktopPkg: string;
  desktopLock: string;
  html: string;
} {
  return {
    pkg: fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
    lock: fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'),
    desktopPkg: fs.readFileSync(path.join(dir, 'desktop', 'package.json'), 'utf8'),
    desktopLock: fs.readFileSync(path.join(dir, 'desktop', 'package-lock.json'), 'utf8'),
    html: fs.readFileSync(path.join(dir, 'src', 'gui', 'index.html'), 'utf8'),
  };
}

describe('bump-version script', () => {
  it('bumps 0.5.29 -> 0.5.30-rc.1 -> 0.5.30 and stays idempotent', async () => {
    const mod = (await import(SCRIPT)) as BumpModule;
    const dir = makeFixture();
    try {
      const before = readAll(dir);
      const lockBefore = JSON.parse(before.lock) as { packages: Record<string, { version: string }> };
      const tsVersionBefore = lockBefore.packages['node_modules/typescript']?.version;

      const r1 = mod.bumpVersion({ cwd: dir, version: '0.5.30-rc.1' });
      assert.equal(r1.changed, true);
      const afterRc = readAll(dir);
      const pkgRc = JSON.parse(afterRc.pkg) as { version: string };
      const lockRc = JSON.parse(afterRc.lock) as {
        version: string;
        packages: Record<string, { version: string }>;
      };
      assert.equal(pkgRc.version, '0.5.30-rc.1');
      assert.equal(lockRc.version, '0.5.30-rc.1');
      assert.equal(lockRc.packages['']?.version, '0.5.30-rc.1');
      assert.equal(lockRc.packages['node_modules/typescript']?.version, tsVersionBefore);
      assert.equal(
        (JSON.parse(afterRc.desktopPkg) as { version: string }).version,
        '0.5.30-rc.1',
      );
      const desktopLockRc = JSON.parse(afterRc.desktopLock) as {
        version: string;
        packages: Record<string, { version: string }>;
      };
      assert.equal(desktopLockRc.version, '0.5.30-rc.1');
      assert.equal(desktopLockRc.packages['']?.version, '0.5.30-rc.1');
      assert.ok(afterRc.html.includes('<title>VideoFlow v0.5.30-rc.1</title>'));
      assert.ok(afterRc.html.includes('<strong>VideoFlow v0.5.30-rc.1</strong>'));

      const r2 = mod.bumpVersion({ cwd: dir, version: '0.5.30' });
      assert.equal(r2.changed, true);
      const afterFinal = readAll(dir);
      const pkgFinal = JSON.parse(afterFinal.pkg) as { version: string };
      const lockFinal = JSON.parse(afterFinal.lock) as {
        version: string;
        packages: Record<string, { version: string }>;
      };
      assert.equal(pkgFinal.version, '0.5.30');
      assert.equal(lockFinal.version, '0.5.30');
      assert.equal(lockFinal.packages['']?.version, '0.5.30');
      assert.equal(lockFinal.packages['node_modules/typescript']?.version, tsVersionBefore);
      assert.equal((JSON.parse(afterFinal.desktopPkg) as { version: string }).version, '0.5.30');
      const desktopLockFinal = JSON.parse(afterFinal.desktopLock) as {
        version: string;
        packages: Record<string, { version: string }>;
      };
      assert.equal(desktopLockFinal.version, '0.5.30');
      assert.equal(desktopLockFinal.packages['']?.version, '0.5.30');
      assert.ok(afterFinal.html.includes('<title>VideoFlow v0.5.30</title>'));
      assert.ok(afterFinal.html.includes('<strong>VideoFlow v0.5.30</strong>'));

      const r3 = mod.bumpVersion({ cwd: dir, version: '0.5.30' });
      assert.equal(r3.changed, false);
      assert.deepEqual(readAll(dir), afterFinal);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects invalid inputs without modifying files', async () => {
    const mod = (await import(SCRIPT)) as BumpModule;
    const dir = makeFixture();
    try {
      const before = readAll(dir);
      for (const bad of ['v0.5.30', '0.5', '01.5.30', '0.5.30-rc.0', '0.5.30-beta.1']) {
        assert.throws(() => mod.bumpVersion({ cwd: dir, version: bad }), bad);
        assert.deepEqual(readAll(dir), before);
      }

      const cliRes = spawnSync(process.execPath, [SCRIPT, 'v0.5.30'], {
        cwd: dir,
        encoding: 'utf8',
      });
      assert.notEqual(cliRes.status, 0);
      assert.deepEqual(readAll(dir), before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects missing HTML label or inconsistent lockfile without modifying files', async () => {
    const mod = (await import(SCRIPT)) as BumpModule;
    const dir1 = makeFixture();
    const dir2 = makeFixture();
    try {
      const htmlPath = path.join(dir1, 'src', 'gui', 'index.html');
      const originalHtml = fs.readFileSync(htmlPath, 'utf8');
      const mutatedHtml = originalHtml.replace(/<strong>VideoFlow v[^<]*<\/strong>/, '<strong>VideoFlow</strong>');
      assert.notEqual(mutatedHtml, originalHtml);
      fs.writeFileSync(htmlPath, mutatedHtml, 'utf8');
      const before1 = readAll(dir1);
      assert.throws(() => mod.bumpVersion({ cwd: dir1, version: '0.5.30' }));
      assert.deepEqual(readAll(dir1), before1);

      const lockPath = path.join(dir2, 'package-lock.json');
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
        version: string;
        packages: Record<string, { version: string }>;
      };
      const rootPkg = lock.packages[''];
      assert.ok(rootPkg);
      rootPkg.version = '0.5.28';
      fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n', 'utf8');
      const before2 = readAll(dir2);
      assert.throws(() => mod.bumpVersion({ cwd: dir2, version: '0.5.30' }));
      assert.deepEqual(readAll(dir2), before2);
    } finally {
      fs.rmSync(dir1, { recursive: true, force: true });
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('rejects missing or drifted desktop package files without modifying files', async () => {
    const mod = (await import(SCRIPT)) as BumpModule;
    const dirMissing = makeFixture();
    const dirDrift = makeFixture();
    try {
      fs.rmSync(path.join(dirMissing, 'desktop'), { recursive: true, force: true });
      const rootBefore = fs.readFileSync(path.join(dirMissing, 'package.json'), 'utf8');
      assert.throws(() => mod.bumpVersion({ cwd: dirMissing, version: '0.6.0' }), /desktop/);
      assert.equal(fs.readFileSync(path.join(dirMissing, 'package.json'), 'utf8'), rootBefore);

      const desktopPkgPath = path.join(dirDrift, 'desktop', 'package.json');
      const dPkg = JSON.parse(fs.readFileSync(desktopPkgPath, 'utf8')) as { version: string };
      dPkg.version = '0.5.34';
      fs.writeFileSync(desktopPkgPath, JSON.stringify(dPkg, null, 2) + '\n', 'utf8');
      const beforeDrift = readAll(dirDrift);
      assert.throws(() => mod.bumpVersion({ cwd: dirDrift, version: '0.6.0' }), /Inconsistent/);
      assert.deepEqual(readAll(dirDrift), beforeDrift);
    } finally {
      fs.rmSync(dirMissing, { recursive: true, force: true });
      fs.rmSync(dirDrift, { recursive: true, force: true });
    }
  });
});
