import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyInit } from '../src/init/apply.js';
import { INIT_LOCK_FILE } from '../src/init/layout.js';
import { parseInitArgs } from '../src/init/options.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGit(dir: string, branch = 'main'): void {
  execFileSync('git', ['init', '-q', '-b', branch], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'VF Tester'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'tester@example.invalid'], { cwd: dir });
}

test('vf init --dry-run does not modify repo or leak secret values, apply matches plan, and second run is no-op', async () => {
  const repo = makeTempDir('vf-init-demo-');
  try {
    initGit(repo);
    fs.mkdirSync(path.join(repo, 'raw'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scenes'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
    fs.writeFileSync(path.join(repo, 'notes.md'), 'See raw/take1.mov\n');
    // Single-line manifest to verify formatting preservation
    fs.writeFileSync(
      path.join(repo, 'asset_manifest.json'),
      '{"assets":[{"id":"a1","path":"raw/take1.mov"},{"id":"a2","path":"./rawblob"}]}\n',
    );
    execFileSync('git', ['add', 'README.md', 'notes.md', 'asset_manifest.json'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'seed'], { cwd: repo });

    fs.writeFileSync(path.join(repo, 'raw', 'take1.mov'), Buffer.alloc(1024, 0x01));
    fs.writeFileSync(path.join(repo, 'scenes', 'rig.blend'), Buffer.alloc(1024, 0x02));
    fs.writeFileSync(path.join(repo, 'data', 'sim.npz'), Buffer.alloc(1024, 0x03));
    fs.writeFileSync(path.join(repo, 'rawblob'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=do-not-print-0532\n');

    const dry = await applyInit(parseInitArgs(['--repo', repo, '--dry-run', '--json']));
    assert.equal(dry.dryRun, true);
    assert.equal(dry.blockers.length, 0);
    assert.equal(JSON.stringify(dry).includes('do-not-print-0532'), false);
    assert.ok(dry.moves.some((m) => m.from === 'asset_manifest.json' && m.to === 'artifacts/asset_manifest.json'));
    assert.ok(dry.moves.some((m) => m.from === 'raw/take1.mov' && m.to === 'assets/raw/take1.mov'));
    assert.ok(dry.moves.some((m) => m.from === 'rawblob' && m.to === 'assets/rawblob'));
    assert.equal(dry.moves.some((m) => m.from === 'scenes/rig.blend'), false);
    assert.ok(dry.warnings.some((w) => w.code === 'UNIGNORED_PROXY_OR_SECRET' && w.path === '.env'));
    assert.ok(dry.manualRefChecks.some((c) => c.file === 'notes.md' && c.oldPath === 'raw/take1.mov'));
    assert.equal(fs.existsSync(path.join(repo, 'raw', 'take1.mov')), true);
    assert.equal(fs.existsSync(path.join(repo, '.gitattributes')), false);

    const applied = await applyInit(parseInitArgs(['--repo', repo, '--json']));
    assert.equal(applied.blockers.length, 0);
    assert.equal(fs.existsSync(path.join(repo, 'assets', 'raw', 'take1.mov')), true);
    assert.equal(fs.existsSync(path.join(repo, 'assets', 'rawblob')), true);
    assert.equal(fs.existsSync(path.join(repo, 'artifacts', 'asset_manifest.json')), true);
    assert.equal(fs.existsSync(path.join(repo, 'raw', 'take1.mov')), false);
    assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' }).trim(), '');

    const rawManifest = fs.readFileSync(path.join(repo, 'artifacts', 'asset_manifest.json'), 'utf8');
    assert.equal(rawManifest.trimEnd().includes('\n'), false, 'single-line manifest formatting should be preserved');
    const manifest = JSON.parse(rawManifest) as { assets: Array<{ path: string }> };
    assert.equal(manifest.assets[0]?.path, 'assets/raw/take1.mov');
    assert.equal(manifest.assets[1]?.path, './assets/rawblob');

    const attrOut = execFileSync(
      'git',
      ['check-attr', 'filter', '--', 'assets/raw/take1.mov', 'assets/rawblob', 'scenes/rig.blend', 'data/sim.npz'],
      { cwd: repo, encoding: 'utf8' },
    );
    assert.equal((attrOut.match(/filter: lfs/g) ?? []).length, 4);

    // Second run is a no-op
    const second = await applyInit(parseInitArgs(['--repo', repo, '--json']));
    assert.equal(second.changes.length, 0);
    assert.equal(second.blockers.length, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('vf init creates new repo with custom branch and --multica; dry-run creates nothing', async () => {
  const base = makeTempDir('vf-init-new-');
  const target = path.join(base, 'project');
  try {
    const dry = await applyInit(parseInitArgs(['--repo', target, '--branch', 'trunk', '--multica', '--dry-run', '--json']));
    assert.equal(dry.blockers.length, 0);
    assert.equal(fs.existsSync(target), false);

    const applied = await applyInit(parseInitArgs(['--repo', target, '--branch', 'trunk', '--multica', '--json']));
    assert.equal(applied.blockers.length, 0);
    assert.equal(applied.git.exists, false, 'report should reflect that the repo did not exist before init');
    assert.equal(execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: target, encoding: 'utf8' }).trim(), 'trunk');
    assert.equal(fs.existsSync(path.join(target, 'assets')), true);
    assert.equal(fs.existsSync(path.join(target, 'artifacts')), true);
    assert.equal(fs.existsSync(path.join(target, 'renders')), true);
    assert.equal(fs.existsSync(path.join(target, INIT_LOCK_FILE)), false);
    const toml = fs.readFileSync(path.join(target, '.multica', 'environments.toml'), 'utf8');
    assert.match(toml, /\[environments\.videoflow\]/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('vf init blocks on dirty repo', async () => {
  const repo = makeTempDir('vf-init-dirty-');
  try {
    initGit(repo);
    fs.writeFileSync(path.join(repo, 'README.md'), '# hello\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), '# edited\n');

    const rep = await applyInit(parseInitArgs(['--repo', repo, '--json']));
    assert.ok(rep.blockers.some((b) => b.code === 'DIRTY_REPO'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('vf init rejects competing destination without overwriting and releases lock', async () => {
  const repo = makeTempDir('vf-init-race-');
  try {
    initGit(repo);
    fs.mkdirSync(path.join(repo, 'raw'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'raw', 'clip.mp4'), Buffer.from('source-bytes'));

    const rep = await applyInit(
      parseInitArgs(['--repo', repo, '--json']),
      process.env,
      {
        beforeMove: (_from, to) => {
          const dst = path.join(repo, to);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, 'competing-bytes');
        },
      },
    );
    assert.ok(rep.blockers.some((b) => b.code === 'APPLY_FAILED'));
    assert.equal(fs.readFileSync(path.join(repo, 'assets', 'raw', 'clip.mp4'), 'utf8'), 'competing-bytes');
    assert.equal(fs.existsSync(path.join(repo, 'raw', 'clip.mp4')), true);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'videoflow-write.lock')), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('vf init rolls back completed moves when a subsequent write fails', async () => {
  const repo = makeTempDir('vf-init-rollback-');
  try {
    initGit(repo);
    fs.mkdirSync(path.join(repo, 'raw'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'raw', 'clip.mp4'), Buffer.from('original-clip'));

    const rep = await applyInit(
      parseInitArgs(['--repo', repo, '--json']),
      process.env,
      {
        beforeWrite: (relPath) => {
          if (relPath === '.gitignore') {
            throw new Error('simulated write failure');
          }
        },
      },
    );
    assert.ok(rep.blockers.some((b) => b.code === 'APPLY_FAILED'));
    assert.equal(fs.existsSync(path.join(repo, 'raw', 'clip.mp4')), true);
    assert.equal(fs.existsSync(path.join(repo, 'assets', 'raw', 'clip.mp4')), false);
    assert.ok(rep.moves.some((m) => m.from === 'raw/clip.mp4' && m.status === 'reverted'));
    assert.equal(fs.existsSync(path.join(repo, '.git', 'videoflow-write.lock')), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('vf init rejects symlink, nested repo root, and linked worktree targets', async () => {
  const base = makeTempDir('vf-init-unsafe-');
  const realDir = path.join(base, 'real');
  const linkDir = path.join(base, 'link');
  const nestedDir = path.join(realDir, 'sub');
  const wtDir = path.join(base, 'wt');
  try {
    fs.mkdirSync(realDir, { recursive: true });
    initGit(realDir);
    fs.writeFileSync(path.join(realDir, 'README.md'), '# root\n');
    execFileSync('git', ['add', 'README.md'], { cwd: realDir });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: realDir });

    fs.symlinkSync(realDir, linkDir);
    const linkRep = await applyInit(parseInitArgs(['--repo', linkDir, '--dry-run', '--json']));
    assert.ok(linkRep.blockers.some((b) => b.code === 'UNSAFE_TARGET'));

    fs.mkdirSync(nestedDir, { recursive: true });
    const nestedRep = await applyInit(parseInitArgs(['--repo', nestedDir, '--dry-run', '--json']));
    assert.ok(nestedRep.blockers.some((b) => b.code === 'UNSAFE_TARGET'));

    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-branch', wtDir], { cwd: realDir });
    const wtRep = await applyInit(parseInitArgs(['--repo', wtDir, '--dry-run', '--json']));
    assert.ok(wtRep.blockers.some((b) => b.code === 'UNSAFE_TARGET'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
