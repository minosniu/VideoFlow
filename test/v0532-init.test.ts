import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyInit } from '../src/init/apply.js';
import { parseInitArgs } from '../src/init/options.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('vf init --dry-run does not modify repo or leak secret values, apply matches plan, and second run is no-op', () => {
  const repo = makeTempDir('vf-init-demo-');
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'VF Tester'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'tester@example.invalid'], { cwd: repo });
    fs.mkdirSync(path.join(repo, 'raw'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scenes'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
    fs.writeFileSync(path.join(repo, 'notes.md'), 'See raw/take1.mov\n');
    fs.writeFileSync(
      path.join(repo, 'asset_manifest.json'),
      JSON.stringify({ assets: [{ id: 'a1', path: 'raw/take1.mov' }, { id: 'a2', path: './rawblob' }] }, null, 2) + '\n',
    );
    execFileSync('git', ['add', 'README.md', 'notes.md', 'asset_manifest.json'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'seed'], { cwd: repo });

    fs.writeFileSync(path.join(repo, 'raw', 'take1.mov'), Buffer.alloc(1024, 0x01));
    fs.writeFileSync(path.join(repo, 'scenes', 'rig.blend'), Buffer.alloc(1024, 0x02));
    fs.writeFileSync(path.join(repo, 'data', 'sim.npz'), Buffer.alloc(1024, 0x03));
    fs.writeFileSync(path.join(repo, 'rawblob'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=do-not-print-0532\n');

    const dry = applyInit(parseInitArgs(['--repo', repo, '--dry-run', '--json']));
    assert.equal(dry.dryRun, true);
    assert.equal(dry.blockers.length, 0);
    assert.equal(JSON.stringify(dry).includes('do-not-print-0532'), false);
    assert.ok(dry.moves.some((m) => m.from === 'asset_manifest.json' && m.to === 'artifacts/asset_manifest.json'));
    assert.ok(dry.moves.some((m) => m.from === 'raw/take1.mov' && m.to === 'assets/raw/take1.mov'));
    assert.ok(dry.moves.some((m) => m.from === 'rawblob' && m.to === 'assets/rawblob'));
    assert.equal(dry.moves.some((m) => m.from === 'scenes/rig.blend'), false);
    assert.ok(dry.warnings.some((w) => w.code === 'UNIGNORED_PROXY_OR_SECRET' && w.path === '.env'));
    assert.ok(dry.manualRefChecks.some((c) => c.file === 'notes.md' && c.oldPath === 'raw/take1.mov'));
    // Dry run left files untouched
    assert.equal(fs.existsSync(path.join(repo, 'raw', 'take1.mov')), true);
    assert.equal(fs.existsSync(path.join(repo, '.gitattributes')), false);

    const applied = applyInit(parseInitArgs(['--repo', repo, '--json']));
    assert.equal(applied.blockers.length, 0);
    assert.equal(fs.existsSync(path.join(repo, 'assets', 'raw', 'take1.mov')), true);
    assert.equal(fs.existsSync(path.join(repo, 'assets', 'rawblob')), true);
    assert.equal(fs.existsSync(path.join(repo, 'artifacts', 'asset_manifest.json')), true);
    assert.equal(fs.existsSync(path.join(repo, 'raw', 'take1.mov')), false);
    assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' }).trim(), '');

    const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'artifacts', 'asset_manifest.json'), 'utf8')) as {
      assets: Array<{ path: string }>;
    };
    assert.equal(manifest.assets[0]?.path, 'assets/raw/take1.mov');
    assert.equal(manifest.assets[1]?.path, './assets/rawblob');

    const attrOut = execFileSync(
      'git',
      ['check-attr', 'filter', '--', 'assets/raw/take1.mov', 'assets/rawblob', 'scenes/rig.blend', 'data/sim.npz'],
      { cwd: repo, encoding: 'utf8' },
    );
    assert.equal((attrOut.match(/filter: lfs/g) ?? []).length, 4);

    // Second run is a no-op
    const second = applyInit(parseInitArgs(['--repo', repo, '--json']));
    assert.equal(second.changes.length, 0);
    assert.equal(second.blockers.length, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('vf init creates new repo with custom branch and --multica; dry-run creates nothing', () => {
  const base = makeTempDir('vf-init-new-');
  const target = path.join(base, 'project');
  try {
    const dry = applyInit(parseInitArgs(['--repo', target, '--branch', 'trunk', '--multica', '--dry-run', '--json']));
    assert.equal(dry.blockers.length, 0);
    assert.equal(fs.existsSync(target), false);

    const applied = applyInit(parseInitArgs(['--repo', target, '--branch', 'trunk', '--multica', '--json']));
    assert.equal(applied.blockers.length, 0);
    assert.equal(execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: target, encoding: 'utf8' }).trim(), 'trunk');
    assert.equal(fs.existsSync(path.join(target, 'assets')), true);
    assert.equal(fs.existsSync(path.join(target, 'artifacts')), true);
    assert.equal(fs.existsSync(path.join(target, 'renders')), true);
    const toml = fs.readFileSync(path.join(target, '.multica', 'environments.toml'), 'utf8');
    assert.match(toml, /\[environments\.videoflow\]/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('vf init blocks on dirty repo', () => {
  const repo = makeTempDir('vf-init-dirty-');
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'VF Tester'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'tester@example.invalid'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), '# hello\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), '# edited\n');

    const rep = applyInit(parseInitArgs(['--repo', repo, '--json']));
    assert.ok(rep.blockers.some((b) => b.code === 'DIRTY_REPO'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
