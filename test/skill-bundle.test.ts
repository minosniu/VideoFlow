import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const verifyScript = path.resolve('scripts/release/verify-skill-bundle.mjs');

function verifyBundleDir(dir: string) {
  execFileSync(process.execPath, [verifyScript, dir], { stdio: 'pipe' });
}

describe('skill bundle verification (v0.5.27)', () => {
  it('verifies .skill archive from HEAD, npm pack --ignore-scripts tgz, and installed vf skill path', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-bundle-check-'));
    try {
      // 1. packSkill({ ref: 'HEAD' })
      const mod = (await import(pathToFileURL(path.resolve('scripts/release/pack-skill.mjs')).href)) as {
        packSkill: (opts: { ref: string; outDir: string }) => { archivePath: string };
      };
      const { archivePath: skillOut } = mod.packSkill({ ref: 'HEAD', outDir: tmp });
      const skillUnzip = path.join(tmp, 'skill-unzip');
      fs.mkdirSync(skillUnzip, { recursive: true });
      execFileSync('unzip', ['-q', skillOut, '-d', skillUnzip], { stdio: 'pipe' });
      verifyBundleDir(path.join(skillUnzip, 'videoflow'));

      // 2. npm pack --ignore-scripts (do NOT wipe dist/ while tests run in parallel)
      const packDir = path.join(tmp, 'pack');
      fs.mkdirSync(packDir, { recursive: true });
      execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir], { stdio: 'pipe' });
      const tgzName = fs.readdirSync(packDir).find((f) => f.endsWith('.tgz'));
      assert.ok(tgzName, 'expected .tgz from npm pack');
      const tgzPath = path.join(packDir, tgzName);
      const tgzUnzip = path.join(tmp, 'tgz-unzip');
      fs.mkdirSync(tgzUnzip, { recursive: true });
      execFileSync('tar', ['-xzf', tgzPath, '-C', tgzUnzip], { stdio: 'pipe' });
      verifyBundleDir(path.join(tgzUnzip, 'package/skills/videoflow'));

      // 3. Offline install into temp prefix and verify vf skill path
      const instDir = path.join(tmp, 'inst');
      fs.mkdirSync(instDir, { recursive: true });
      execFileSync('npm', ['install', '--prefix', instDir, tgzPath], { stdio: 'pipe' });
      const vfBin = path.join(instDir, 'node_modules/.bin/vf');
      const skillPath = execFileSync(vfBin, ['skill', 'path'], { encoding: 'utf8' }).trim();
      verifyBundleDir(skillPath);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
