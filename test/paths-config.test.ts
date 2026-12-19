import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig, parseConfig } from '../src/config.js';
import { ConfigError, HomeInsideRepoError, InvalidPathError } from '../src/errors.js';
import {
  assertHomeOutsideRepo,
  assertPosixRelativePath,
  assertProjectId,
  resolvePathInsideDir,
} from '../src/paths.js';
import { runCli } from '../src/cli.js';

describe('paths and config', () => {
  it('rejects a home directory inside the repository', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-repo-'));
    assert.throws(() => assertHomeOutsideRepo(path.join(repo, '.videoflow'), repo), HomeInsideRepoError);
  });

  it('rejects a missing home path and a symlink that resolve inside the checkout', () => {
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-checkout-home-'));
    const missing = path.join(checkout, '.videoflow');
    assert.equal(fs.existsSync(missing), false);
    assert.throws(() => assertHomeOutsideRepo(missing, checkout), HomeInsideRepoError);

    const inside = path.join(checkout, 'inside-home');
    fs.mkdirSync(inside);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-home-link-'));
    const link = path.join(outside, 'home');
    fs.symlinkSync(inside, link);
    assert.throws(() => assertHomeOutsideRepo(link, checkout), HomeInsideRepoError);

    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-home-ok-'));
    assertHomeOutsideRepo(external, checkout);
  });

  it('keeps relative POSIX paths inside the project', () => {
    assert.equal(assertPosixRelativePath('assets/audio/voice_02.wav'), 'assets/audio/voice_02.wav');
    assert.throws(() => assertPosixRelativePath('../secret'), InvalidPathError);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-root-'));
    fs.mkdirSync(path.join(root, 'assets'));
    const resolved = resolvePathInsideDir(root, 'assets');
    assert.equal(resolved.startsWith(fs.realpathSync(root)), true);
  });

  it('loads a slim OpenMontage config', () => {
    const parsed = parseConfig({ openmontage: { dir: '/opt/OpenMontage' } });
    assert.equal(parsed.openmontage?.dir, '/opt/OpenMontage');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-home-'));
    assert.deepEqual(loadConfig(home), {});
    assert.throws(() => parseConfig([]), ConfigError);
    assertProjectId('sky-blue');
  });

  it('CLI refuses a home inside the tool repository', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-cli-repo-'));
    const result = await runCli(['--help'], { homeDir: repo, repoDir: repo });
    assert.equal(result.exitCode, 2);
  });
});
