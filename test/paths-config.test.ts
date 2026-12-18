import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, parseConfig, DEFAULT_CONFIG } from '../src/config.js';
import {
  ConfigError,
  HomeInsideRepoError,
  InvalidIdError,
  InvalidPathError,
} from '../src/errors.js';
import {
  assertCasDigest,
  assertHomeOutsideRepo,
  assertPosixRelativePath,
  assertProjectId,
  assertStageId,
  assertWorkflowId,
  resolvePathInsideDir,
  resolveThroughExistingAncestor,
} from '../src/paths.js';
import { resolveHomeDir, runCli } from '../src/cli.js';

const SHA256_A = `sha256:${'a'.repeat(64)}`;
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function findRepoDir(startDir: string): string {
  let current = startDir;
  while (true) {
    const pkg = path.join(current, 'package.json');
    const workflows = path.join(current, 'workflows');
    if (fs.existsSync(pkg) && fs.existsSync(workflows)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error('Cannot find VideoFlow repository root from test file');
    }
    current = parent;
  }
}

const REPO_DIR = findRepoDir(TEST_DIR);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('assertHomeOutsideRepo', () => {
  let root: string;
  let repo: string;

  before(() => {
    root = makeTempDir('vf-home-');
    repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'README.md'), '# repo\n');
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rejects a home directory equal to the repo root', () => {
    assert.throws(
      () => assertHomeOutsideRepo(repo, repo),
      HomeInsideRepoError,
    );
  });

  it('rejects an existing home nested inside the repo', () => {
    const nested = path.join(repo, 'tmp-home');
    fs.mkdirSync(nested);
    assert.throws(
      () => assertHomeOutsideRepo(nested, repo),
      HomeInsideRepoError,
    );
  });

  it('rejects a home directory named with a .. prefix inside the repo', () => {
    const dotted = path.join(repo, '..home');
    fs.mkdirSync(dotted);
    assert.throws(
      () => assertHomeOutsideRepo(dotted, repo),
      HomeInsideRepoError,
    );
  });

  it('rejects a dangling symlink whose target is inside the repo', () => {
    const dangling = path.join(root, 'dangling-home');
    fs.symlinkSync(path.join(repo, 'future-home'), dangling);
    assert.throws(
      () => assertHomeOutsideRepo(dangling, repo),
      HomeInsideRepoError,
    );
  });

  it('rejects a non-existent home nested inside the repo', () => {
    const missing = path.join(repo, 'does-not-exist', 'home');
    assert.throws(
      () => assertHomeOutsideRepo(missing, repo),
      (err: unknown) => {
        assert.ok(err instanceof HomeInsideRepoError);
        assert.match(err.message, /must stay outside/);
        return true;
      },
    );
  });

  it('rejects a symlink that points inside the repo', () => {
    const link = path.join(root, 'home-link');
    fs.symlinkSync(repo, link);
    assert.throws(
      () => assertHomeOutsideRepo(link, repo),
      HomeInsideRepoError,
    );
  });

  it('rejects a symlink to a nested directory inside the repo', () => {
    const nested = path.join(repo, 'inside-home');
    fs.mkdirSync(nested, { recursive: true });
    const link = path.join(root, 'nested-home-link');
    fs.symlinkSync(nested, link);
    assert.throws(
      () => assertHomeOutsideRepo(link, repo),
      HomeInsideRepoError,
    );
  });

  it('accepts a home directory outside the repo, including a missing leaf', () => {
    const outside = path.join(root, 'outside-home');
    assert.doesNotThrow(() => assertHomeOutsideRepo(outside, repo));
    fs.mkdirSync(outside);
    assert.doesNotThrow(() => assertHomeOutsideRepo(outside, repo));
  });

  it('compares through symlink ancestors such as macOS /var → /private/var', () => {
    const unresolvedRepo = repo;
    const realRepo = fs.realpathSync(repo);
    if (unresolvedRepo !== realRepo) {
      assert.throws(
        () => assertHomeOutsideRepo(unresolvedRepo, realRepo),
        HomeInsideRepoError,
      );
    }
    const unresolvedOutside = path.join(root, 'var-style-home');
    assert.doesNotThrow(() =>
      assertHomeOutsideRepo(unresolvedOutside, realRepo),
    );
    assert.equal(
      resolveThroughExistingAncestor(unresolvedOutside),
      path.join(fs.realpathSync(root), 'var-style-home'),
    );
  });
});

describe('ID and POSIX path validation', () => {
  it('accepts valid workflowId and stageId values', () => {
    assert.doesNotThrow(() => assertWorkflowId('animated-explainer'));
    assert.doesNotThrow(() => assertWorkflowId('a'));
    assert.doesNotThrow(() => assertStageId('research'));
    assert.doesNotThrow(() => assertStageId('scene-01'));
  });

  it('rejects invalid workflowId and stageId values', () => {
    for (const id of ['', 'Animated', '-lead', 'has_underscore', 'has space']) {
      assert.throws(() => assertWorkflowId(id), InvalidIdError);
      assert.throws(() => assertStageId(id), InvalidIdError);
    }
  });

  it('accepts valid projectId values', () => {
    assert.doesNotThrow(() => assertProjectId('demo'));
    assert.doesNotThrow(() => assertProjectId('Demo.1'));
    assert.doesNotThrow(() => assertProjectId('a_b-c.d'));
  });

  it('rejects invalid projectId values', () => {
    for (const id of ['', '.hidden', '../x', 'a/b', 'a\\b', 'foo..bar']) {
      assert.throws(() => assertProjectId(id), InvalidIdError);
    }
  });

  it('accepts a valid CasDigest and rejects invalid ones', () => {
    assert.doesNotThrow(() => assertCasDigest(SHA256_A));
    for (const digest of [
      '',
      'sha256:abc',
      `SHA256:${'a'.repeat(64)}`,
      `sha256:${'A'.repeat(64)}`,
      `sha256:${'a'.repeat(63)}`,
      `sha256:${'g'.repeat(64)}`,
      'not-a-digest',
    ]) {
      assert.throws(() => assertCasDigest(digest), InvalidIdError);
    }
  });

  it('accepts POSIX relative paths and rejects traversal or absolute paths', () => {
    assert.equal(
      assertPosixRelativePath('metadata/research.json'),
      'metadata/research.json',
    );
    assert.equal(assertPosixRelativePath('assets/audio/a.wav'), 'assets/audio/a.wav');
    assert.throws(() => assertPosixRelativePath(''), InvalidPathError);
    assert.throws(() => assertPosixRelativePath('/tmp/x'), InvalidPathError);
    assert.throws(() => assertPosixRelativePath('../secret'), InvalidPathError);
    assert.throws(() => assertPosixRelativePath('foo/../bar'), InvalidPathError);
    assert.throws(() => assertPosixRelativePath('foo\\bar'), InvalidPathError);
    assert.throws(() => assertPosixRelativePath('foo/\0bar'), InvalidPathError);
  });
});

describe('resolvePathInsideDir', () => {
  let root: string;
  let project: string;

  before(() => {
    root = makeTempDir('vf-inside-');
    project = path.join(root, 'project');
    fs.mkdirSync(path.join(project, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(project, 'assets', 'a.txt'), 'ok');
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('resolves a POSIX relative path that stays inside the workspace', () => {
    assert.equal(
      resolvePathInsideDir(project, 'assets/a.txt'),
      fs.realpathSync(path.join(project, 'assets', 'a.txt')),
    );
  });

  it('rejects a symlink that escapes the workspace', () => {
    const secret = path.join(root, 'secret.txt');
    fs.writeFileSync(secret, 'secret');
    fs.symlinkSync(secret, path.join(project, 'assets', 'link.txt'));
    assert.throws(
      () => resolvePathInsideDir(project, 'assets/link.txt'),
      InvalidPathError,
    );
  });

  it('rejects a dangling symlink whose target is outside the workspace', () => {
    fs.symlinkSync(
      path.join(root, 'missing-outside.txt'),
      path.join(project, 'assets', 'dangling.txt'),
    );
    assert.throws(
      () => resolvePathInsideDir(project, 'assets/dangling.txt'),
      InvalidPathError,
    );
  });
});

describe('relative symlink in a symlinked parent directory', () => {
  let root: string;

  before(() => {
    root = makeTempDir('vf-rel-link-');
    fs.mkdirSync(path.join(root, 'actual', 'dir'), { recursive: true });
    fs.writeFileSync(path.join(root, 'actual', 'escaped.txt'), 'canonical');
    fs.writeFileSync(path.join(root, 'escaped.txt'), 'uncanonical');
    fs.symlinkSync(path.join(root, 'actual', 'dir'), path.join(root, 'alias'));
    fs.symlinkSync('../escaped.txt', path.join(root, 'alias', 'rel-link'));
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('resolves a relative target against the realpath of the symlink parent', () => {
    const resolved = resolveThroughExistingAncestor(
      path.join(root, 'alias', 'rel-link'),
    );
    assert.equal(resolved, fs.realpathSync(path.join(root, 'actual', 'escaped.txt')));
    assert.equal(fs.readFileSync(resolved, 'utf8'), 'canonical');
    assert.notEqual(resolved, path.join(root, 'escaped.txt'));
  });

  it('rejects that relative link when the canonical target leaves the workspace', () => {
    assert.throws(
      () => resolvePathInsideDir(path.join(root, 'alias'), 'rel-link'),
      InvalidPathError,
    );
  });
});

describe('loadConfig', () => {
  let home: string;

  before(() => {
    home = makeTempDir('vf-cfg-');
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('returns default claude, codex, and gemini profiles when config.json is missing', () => {
    const cfg = loadConfig(home);
    assert.equal(cfg.defaultAgent, 'claude');
    assert.deepEqual(Object.keys(cfg.agents).sort(), ['claude', 'codex', 'gemini']);
    assert.deepEqual(cfg.agents.claude, { cmd: 'claude', args: ['-p', '{{prompt}}'] });
    assert.deepEqual(cfg.agents.codex, { cmd: 'codex', args: ['exec', '{{prompt}}'] });
    assert.deepEqual(cfg.agents.gemini, { cmd: 'gemini', args: ['-p', '{{prompt}}'] });
    cfg.defaultAgent = 'mutated';
    assert.equal(DEFAULT_CONFIG.defaultAgent, 'claude');
  });

  it('parses a custom valid config.json', () => {
    const customHome = makeTempDir('vf-cfg-ok-');
    fs.writeFileSync(
      path.join(customHome, 'config.json'),
      JSON.stringify({
        defaultAgent: 'codex',
        agents: {
          codex: { cmd: 'codex', args: ['exec', '{{prompt}}'] },
          local: { cmd: 'node', args: ['agent.mjs', '{{prompt}}'] },
        },
      }),
    );
    const cfg = loadConfig(customHome);
    assert.equal(cfg.defaultAgent, 'codex');
    assert.equal(cfg.agents.local?.cmd, 'node');
    fs.rmSync(customHome, { recursive: true, force: true });
  });

  it('rejects invalid config structures with a clear error', () => {
    assert.throws(() => parseConfig(null), ConfigError);
    assert.throws(() => parseConfig([]), ConfigError);
    assert.throws(() => parseConfig({ defaultAgent: 'claude' }), ConfigError);
    assert.throws(
      () =>
        parseConfig({
          defaultAgent: 'missing',
          agents: { claude: { cmd: 'claude', args: ['-p', '{{prompt}}'] } },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /defaultAgent "missing"/);
        return true;
      },
    );
    assert.throws(
      () =>
        parseConfig({
          defaultAgent: 'claude',
          agents: { claude: { cmd: 'claude' } },
        }),
      ConfigError,
    );
    const badHome = makeTempDir('vf-cfg-bad-');
    fs.writeFileSync(path.join(badHome, 'config.json'), '{not json');
    assert.throws(() => loadConfig(badHome), ConfigError);
    fs.rmSync(badHome, { recursive: true, force: true });
  });

  it('does not treat Object.prototype keys as agent profiles', () => {
    assert.throws(
      () =>
        parseConfig({
          defaultAgent: 'toString',
          agents: { claude: { cmd: 'claude', args: [] } },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /defaultAgent "toString"/);
        return true;
      },
    );
  });
});

describe('CLI home/repo guard', () => {
  it('prints help when home is outside the repo', async () => {
    const result = await runCli(['--help'], {
      homeDir: path.join(os.tmpdir(), 'vf-cli-outside-home'),
      repoDir: REPO_DIR,
    });
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /VideoFlow CLI/);
  });

  it('prints the version matching package.json and package-lock.json (in-process and built CLI)', async () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'),
    ) as { version: string };
    const lock = JSON.parse(
      fs.readFileSync(path.join(REPO_DIR, 'package-lock.json'), 'utf8'),
    ) as { version: string; packages?: Record<string, { version?: string }> };
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages?.['']?.version, pkg.version);
    const homeDir = path.join(os.tmpdir(), 'vf-cli-outside-home');

    const result = await runCli(['--version'], {
      homeDir,
      repoDir: REPO_DIR,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, `${pkg.version}\n`);

    const builtCli = path.join(REPO_DIR, 'dist', 'cli.js');
    const proc = spawnSync(process.execPath, [builtCli, '--version'], {
      cwd: os.tmpdir(),
      env: { ...process.env, VIDEOFLOW_HOME: homeDir },
      encoding: 'utf8',
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(proc.stdout, `${pkg.version}\n`);
  });

  it('refuses to start when VIDEOFLOW_HOME is inside the repo', async () => {
    const result = await runCli(['--help'], {
      homeDir: path.join(REPO_DIR, 'tmp-home'),
      repoDir: REPO_DIR,
    });
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /must stay outside/);
  });

  it('treats empty or whitespace VIDEOFLOW_HOME as unset', () => {
    const userHome = '/tmp/vf-user-home';
    assert.equal(
      resolveHomeDir({ VIDEOFLOW_HOME: '' }, userHome),
      path.join(userHome, '.videoflow'),
    );
    assert.equal(
      resolveHomeDir({ VIDEOFLOW_HOME: '   ' }, userHome),
      path.join(userHome, '.videoflow'),
    );
    assert.equal(
      resolveHomeDir({ VIDEOFLOW_HOME: '/custom/home' }, userHome),
      '/custom/home',
    );
  });
});

describe('compiled CLI binary', () => {
  const distCli = path.join(REPO_DIR, 'dist', 'cli.js');

  it('exits 0 for --help when home is outside the repo', () => {
    assert.ok(fs.existsSync(distCli), 'dist/cli.js must exist; npm test builds first');
    const result = spawnSync(process.execPath, [distCli, '--help'], {
      env: {
        ...process.env,
        VIDEOFLOW_HOME: path.join(os.tmpdir(), 'vf-cli-bin-home'),
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /VideoFlow CLI/);
  });

  it('exits non-zero when VIDEOFLOW_HOME is <repo>/tmp-home', () => {
    assert.ok(fs.existsSync(distCli), 'dist/cli.js must exist; npm test builds first');
    const result = spawnSync(process.execPath, [distCli, '--help'], {
      env: {
        ...process.env,
        VIDEOFLOW_HOME: path.join(REPO_DIR, 'tmp-home'),
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must stay outside/);
  });

  it('runs and enforces the Home/Repo guard when invoked through a symlink', () => {
    assert.ok(fs.existsSync(distCli), 'dist/cli.js must exist; npm test builds first');
    const tmp = makeTempDir('vf-cli-link-');
    const link = path.join(tmp, 'vf');
    fs.symlinkSync(distCli, link);
    try {
      const help = spawnSync(process.execPath, [link, '--help'], {
        env: {
          ...process.env,
          VIDEOFLOW_HOME: path.join(os.tmpdir(), 'vf-cli-link-home'),
        },
        encoding: 'utf8',
      });
      assert.equal(help.status, 0);
      assert.match(help.stdout, /VideoFlow CLI/);

      const blocked = spawnSync(process.execPath, [link, '--help'], {
        env: {
          ...process.env,
          VIDEOFLOW_HOME: path.join(REPO_DIR, 'tmp-home'),
        },
        encoding: 'utf8',
      });
      assert.notEqual(blocked.status, 0);
      assert.match(blocked.stderr, /must stay outside/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
