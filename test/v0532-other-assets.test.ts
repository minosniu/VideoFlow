import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assetKindFromPath, headSha, readSnapshotAssets } from '../src/git/snapshots.js';
import { saveSnapshot } from '../src/save.js';

test('other LFS assets (.blend, .npz, extensionless binary) appear as kind=other in snapshot assets', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-other-assets-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'VF Tester'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'tester@example.invalid'], { cwd: repo });
    execFileSync('git', ['lfs', 'install', '--local'], { cwd: repo });
    fs.writeFileSync(
      path.join(repo, '.gitattributes'),
      '*.blend filter=lfs diff=lfs merge=lfs -text\n*.npz filter=lfs diff=lfs merge=lfs -text\n/custom/rawblob filter=lfs diff=lfs merge=lfs -text\n',
    );
    fs.mkdirSync(path.join(repo, 'scenes'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'custom'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'scenes', 'rig.blend'), Buffer.alloc(1024, 0x01));
    fs.writeFileSync(path.join(repo, 'data', 'sim.npz'), Buffer.alloc(1024, 0x02));
    fs.writeFileSync(path.join(repo, 'custom', 'rawblob'), Buffer.alloc(1024, 0x03));

    const res = await saveSnapshot(repo, {
      message: 'seed other assets',
      paths: ['.gitattributes', 'scenes', 'data', 'custom'],
      strictLfs: true,
    });
    assert.equal(res.status, 'saved');
    assert.equal(res.warnings, undefined);

    const sha = headSha(repo);
    const assets = readSnapshotAssets(repo, sha);
    for (const rel of ['scenes/rig.blend', 'data/sim.npz', 'custom/rawblob']) {
      assert.equal(assetKindFromPath(rel), 'other', rel);
      const found = assets.allAssets.find((a) => a.path === rel);
      assert.ok(found, `expected ${rel} in snapshot assets`);
      assert.equal(found.kind, 'other', rel);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
