import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCli } from '../src/cli.js';
import { ledgerPath } from '../src/state/paths.js';
import {
  checkoutProjectRepoDir,
  checkoutProjectsDir,
  isPathEqualOrInside,
} from '../src/paths.js';
import { git, initReadyProject, makeTempProject, testEnv, VF_ROOT } from './helpers/archive.js';

function gitOut(repoDir: string, args: string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync('git', args, { cwd: repoDir, env, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout;
}

describe('checkout project layout', () => {
  it('keeps local projects inside the checkout and out of ordinary outer staging', async () => {
    const gitignore = fs.readFileSync(path.join(VF_ROOT, '.gitignore'), 'utf8');
    assert.match(gitignore, /^\/projects\/$/m);

    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-checkout-'));
    const homeDir = path.join(outer, '..', `${path.basename(outer)}-home`);
    fs.mkdirSync(homeDir, { recursive: true });
    const project = makeTempProject();
    project.homeDir = homeDir;
    project.repoDir = checkoutProjectRepoDir(outer, project.projectId);
    fs.mkdirSync(checkoutProjectsDir(outer), { recursive: true });
    fs.mkdirSync(project.repoDir, { recursive: true });
    fs.writeFileSync(path.join(outer, '.gitignore'), gitignore);
    fs.writeFileSync(path.join(outer, 'README.outer'), 'outer checkout\n');

    gitOut(outer, ['init', '-b', 'main'], project.env);
    gitOut(outer, ['config', '--local', 'user.name', 'VideoFlow'], project.env);
    gitOut(outer, ['config', '--local', 'user.email', 'videoflow@local.invalid'], project.env);

    await initReadyProject(project);
    fs.writeFileSync(path.join(project.repoDir, 'marker.txt'), 'inner project\n');
    git(project.repoDir, ['add', '--', 'marker.txt'], project.env);
    git(
      project.repoDir,
      ['-c', 'commit.gpgsign=false', 'commit', '-m', 'inner marker'],
      project.env,
    );
    const innerHead = git(project.repoDir, ['rev-parse', 'HEAD'], project.env);
    assert.equal(innerHead.length, 40);
    assert.equal(fs.existsSync(path.join(project.repoDir, '.git')), true);
    assert.equal(fs.existsSync(path.join(project.repoDir, '.gitattributes')), true);

    gitOut(outer, ['add', '-A'], project.env);
    const staged = gitOut(outer, ['diff', '--cached', '--name-only'], project.env)
      .split('\n')
      .filter((line) => line.length > 0);
    assert.equal(staged.includes('README.outer'), true);
    assert.equal(staged.some((line) => line === 'projects' || line.startsWith('projects/')), false);
    const ignored = gitOut(outer, ['check-ignore', '-v', `projects/${project.projectId}`], project.env);
    assert.match(ignored, /\/projects\//);
    const outerStatus = gitOut(outer, ['status', '--porcelain'], project.env);
    assert.equal(outerStatus.includes('projects/'), false);

    const ledger = ledgerPath(project.homeDir, project.projectId);
    assert.equal(isPathEqualOrInside(ledger, project.repoDir), false);
    assert.equal(isPathEqualOrInside(ledger, outer), false);
    assert.equal(isPathEqualOrInside(project.homeDir, outer), false);

    const workA = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-work-a-'));
    const workB = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-work-b-'));
    const fromA = checkoutProjectRepoDir(outer, project.projectId);
    const previous = process.cwd();
    try {
      process.chdir(workA);
      const resolvedA = checkoutProjectRepoDir(outer, project.projectId);
      process.chdir(workB);
      const resolvedB = checkoutProjectRepoDir(outer, project.projectId);
      assert.equal(resolvedA, fromA);
      assert.equal(resolvedB, fromA);
      assert.notEqual(path.resolve('projects', project.projectId), fromA);
    } finally {
      process.chdir(previous);
    }
  });

  it('refuses a home inside the checkout before writing a ledger', async () => {
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-home-guard-'));
    const env = testEnv();
    const projectRepo = checkoutProjectRepoDir(checkout, 'sky-blue');
    fs.mkdirSync(projectRepo, { recursive: true });

    const missingHome = path.join(checkout, '.videoflow');
    const missing = await runCli(
      ['project', 'init', '--repo', projectRepo, '--project', 'sky-blue', '--json'],
      { homeDir: missingHome, repoDir: checkout, env, pathEnv: env.PATH },
    );
    assert.equal(missing.exitCode, 2);
    assert.match(missing.stderr, /HOME_INSIDE_REPO|must stay outside the VideoFlow checkout/);
    assert.equal(fs.existsSync(missingHome), false);
    assert.equal(fs.existsSync(ledgerPath(missingHome, 'sky-blue')), false);
    assert.equal(fs.existsSync(path.join(projectRepo, '.git')), false);

    const insideHome = path.join(checkout, 'inside-home');
    fs.mkdirSync(insideHome);
    const linkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-home-symlink-'));
    const linkedHome = path.join(linkRoot, 'home');
    fs.symlinkSync(insideHome, linkedHome);
    const linked = await runCli(
      ['project', 'init', '--repo', projectRepo, '--project', 'sky-blue', '--json'],
      { homeDir: linkedHome, repoDir: checkout, env, pathEnv: env.PATH },
    );
    assert.equal(linked.exitCode, 2);
    assert.equal(fs.existsSync(ledgerPath(insideHome, 'sky-blue')), false);
    assert.equal(fs.existsSync(path.join(insideHome, 'projects')), false);
    assert.equal(fs.existsSync(path.join(projectRepo, '.git')), false);

    const externalHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-home-external-'));
    const allowed = await runCli(
      ['project', 'init', '--repo', projectRepo, '--project', 'sky-blue', '--json'],
      { homeDir: externalHome, repoDir: checkout, env, pathEnv: env.PATH },
    );
    assert.equal(allowed.exitCode, 0, allowed.stderr);
    assert.equal(fs.existsSync(ledgerPath(externalHome, 'sky-blue')) || fs.existsSync(path.join(externalHome, 'projects', 'sky-blue')), true);
    assert.equal(isPathEqualOrInside(externalHome, checkout), false);
  });
});
