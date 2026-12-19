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
