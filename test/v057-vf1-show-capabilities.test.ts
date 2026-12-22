import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.js';
import { capabilities } from '../src/edit/capabilities.js';
import { showRevision } from '../src/edit/show.js';
import { readLegacyIdentitiesAt, readLegacyRemixesAt } from '../src/readers/legacy/index.js';
import { readEditDecisionsAt, readScenePlanAt } from '../src/readers/openmontage/index.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeTempRepo(prefix: string): { repoDir: string; homeDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  return {
    repoDir,
    homeDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function commitAll(repoDir: string, message: string): string {
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', message]);
  return git(repoDir, ['rev-parse', 'HEAD']);
}

test('VF-1: capabilities() covers every §2.3 row independently', () => {
  const fx = makeTempRepo('vf1-caps-');
  try {
    // 1. Git files only
    fs.writeFileSync(path.join(fx.repoDir, 'README.md'), 'hello\n', 'utf8');
    const sha1 = commitAll(fx.repoDir, 'git only');
    const c1 = Object.fromEntries(capabilities(fx.repoDir, sha1).map((c) => [c.op, c]));
    assert.equal(c1.git_files!.enabled, true);
    assert.equal(c1.scene_plan!.enabled, false);
    assert.equal(c1.scene_plan!.status, 'absent');
    assert.equal(c1.asset_manifest!.enabled, false);
    assert.equal(c1.edit_decisions!.enabled, false);
    assert.equal(c1.scene_use_link!.enabled, false);

    // 2. scene_plan present with edit_decisions absent
    writeJson(path.join(fx.repoDir, 'artifacts/scene_plan.json'), {
      scenes: [{ id: 'scene-01' }, { id: 'scene-02' }, { id: 'scene-03' }],
    });
    const sha2 = commitAll(fx.repoDir, 'scene_plan only');
    const c2 = Object.fromEntries(capabilities(fx.repoDir, sha2).map((c) => [c.op, c]));
    assert.equal(c2.scene_plan!.enabled, true);
    assert.equal(c2.asset_manifest!.enabled, false);
    assert.equal(c2.edit_decisions!.enabled, false);
    assert.equal(c2.scene_use_link!.enabled, false);

    // 3. asset_manifest present
    writeJson(path.join(fx.repoDir, 'artifacts/asset_manifest.json'), {
      assets: [{ id: 'asset-01', path: 'assets/shot01.mp4' }],
    });
    const sha3 = commitAll(fx.repoDir, 'add asset_manifest');
    const c3 = Object.fromEntries(capabilities(fx.repoDir, sha3).map((c) => [c.op, c]));
    assert.equal(c3.asset_manifest!.enabled, true);
    assert.equal(c3.edit_decisions!.enabled, false);

    // 4. edit_decisions present WITHOUT explicit scene_id -> scene_use_link is ambiguous
    writeJson(path.join(fx.repoDir, 'artifacts/edit_decisions.json'), {
      cuts: [{ id: 'cut-01', source: 'assets/shot01.mp4', in_seconds: 0, out_seconds: 2 }],
    });
    const sha4 = commitAll(fx.repoDir, 'edit_decisions without link');
    const c4 = Object.fromEntries(capabilities(fx.repoDir, sha4).map((c) => [c.op, c]));
    assert.equal(c4.edit_decisions!.enabled, true);
    assert.equal(c4.scene_use_link!.enabled, false);
    assert.equal(c4.scene_use_link!.status, 'ambiguous');

    // 5. edit_decisions WITH explicit scene_id -> scene_use_link enabled
    writeJson(path.join(fx.repoDir, 'artifacts/edit_decisions.json'), {
      cuts: [{ id: 'cut-01', scene_id: 'scene-01', source: 'assets/shot01.mp4', in_seconds: 0, out_seconds: 2 }],
    });
    const sha5 = commitAll(fx.repoDir, 'edit_decisions with link');
    const c5 = Object.fromEntries(capabilities(fx.repoDir, sha5).map((c) => [c.op, c]));
    assert.equal(c5.scene_use_link!.enabled, true);
    assert.equal(c5.scene_use_link!.status, 'ok');
  } finally {
    fx.cleanup();
  }
});

test('VF-1: readers distinguish absent vs corrupt and legacy records stay read-only', () => {
  const fx = makeTempRepo('vf1-legacy-');
  try {
    fs.mkdirSync(path.join(fx.repoDir, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(fx.repoDir, 'artifacts/scene_plan.json'), '{not-json', 'utf8');
    fs.mkdirSync(path.join(fx.repoDir, 'videoflow/remixes'), { recursive: true });
    fs.writeFileSync(path.join(fx.repoDir, 'videoflow/remixes/bad.json'), '{broken', 'utf8');
    writeJson(path.join(fx.repoDir, 'videoflow/identity/map.json'), { format: 1, mappings: [] });

    const sha = commitAll(fx.repoDir, 'corrupt and legacy');
    const treeBefore = git(fx.repoDir, ['ls-tree', '-r', sha]);

    assert.equal(readScenePlanAt(fx.repoDir, sha).status, 'corrupt');
    assert.equal(readEditDecisionsAt(fx.repoDir, sha).status, 'absent');

    const remixes = readLegacyRemixesAt(fx.repoDir, sha);
    assert.equal(remixes.length, 1);
    assert.equal(remixes[0]!.status, 'corrupt');

    const ids = readLegacyIdentitiesAt(fx.repoDir, sha);
    assert.equal(ids.length, 1);
    assert.equal(ids[0]!.status, 'ok');

    const treeAfter = git(fx.repoDir, ['ls-tree', '-r', sha]);
    assert.equal(treeAfter, treeBefore);
  } finally {
    fx.cleanup();
  }
});

test('VF-1: vf show V5 --json returns provenance and is identical after deleting ~/.videoflow', async () => {
  const fx = makeTempRepo('vf1-show-v5-');
  try {
    writeJson(path.join(fx.repoDir, 'artifacts/scene_plan.json'), {
      scenes: [{ id: 'scene-01' }, { id: 'scene-02' }, { id: 'scene-03' }],
    });
    writeJson(path.join(fx.repoDir, 'artifacts/asset_manifest.json'), {
      assets: [
        { id: 'asset-s1', path: 'assets/v4_shot1.mp4' },
        { id: 'asset-s2', path: 'assets/v2_shot2.mp4' },
        { id: 'asset-s3', path: 'assets/v3_shot3.mp4' },
        { id: 'asset-nar', path: 'assets/v1_narration.wav' },
        { id: 'asset-mus', path: 'assets/v4_music.wav' },
      ],
    });
    writeJson(path.join(fx.repoDir, 'artifacts/edit_decisions.json'), {
      cuts: [
        { id: 'cut-01', scene_id: 'scene-01', role: 'visual', source: 'assets/v4_shot1.mp4', in_seconds: 0, out_seconds: 3 },
        { id: 'cut-02', scene_id: 'scene-02', role: 'visual', source: 'assets/v2_shot2.mp4', in_seconds: 3, out_seconds: 6 },
        { id: 'cut-03', scene_id: 'scene-03', role: 'visual', source: 'assets/v3_shot3.mp4', in_seconds: 6, out_seconds: 9 },
        { id: 'nar-01', scene_id: 'scene-02', role: 'narration', source: 'assets/v1_narration.wav', in_seconds: 4, out_seconds: 7.5 },
        { id: 'mus-01', role: 'music', source: 'assets/v4_music.wav', in_seconds: 0, out_seconds: 9 },
      ],
    });
    const dummySha = '1'.repeat(40);
    writeJson(path.join(fx.repoDir, 'videoflow/evidence/ev-cut01.json'), {
      format: 1,
      kind: 'videoflow.evidence',
      action: 'import',
      source: { sha: dummySha, path: 'assets/v4_shot1.mp4', releaseId: 'V4' },
      use: { path: 'artifacts/edit_decisions.json', cutId: 'cut-01', sceneId: 'scene-01', role: 'visual' },
    });
    writeJson(path.join(fx.repoDir, 'videoflow/evidence/ev-cut02.json'), {
      format: 1,
      kind: 'videoflow.evidence',
      action: 'import',
      source: { sha: dummySha, path: 'assets/v2_shot2.mp4', releaseId: 'V2' },
      use: { path: 'artifacts/edit_decisions.json', cutId: 'cut-02', sceneId: 'scene-02', role: 'visual' },
    });
    writeJson(path.join(fx.repoDir, 'videoflow/evidence/ev-cut03.json'), {
      format: 1,
      kind: 'videoflow.evidence',
      action: 'import',
      source: { sha: dummySha, path: 'assets/v3_shot3.mp4', releaseId: 'V3' },
      use: { path: 'artifacts/edit_decisions.json', cutId: 'cut-03', sceneId: 'scene-03', role: 'visual' },
    });
    writeJson(path.join(fx.repoDir, 'videoflow/evidence/ev-nar01.json'), {
      format: 1,
      kind: 'videoflow.evidence',
      action: 'import',
      source: { sha: dummySha, path: 'assets/v1_narration.wav', releaseId: 'V1' },
      use: { path: 'artifacts/edit_decisions.json', cutId: 'nar-01', sceneId: 'scene-02', role: 'narration' },
    });
    writeJson(path.join(fx.repoDir, 'videoflow/evidence/ev-mus01.json'), {
      format: 1,
      kind: 'videoflow.evidence',
      action: 'import',
      source: { sha: dummySha, path: 'assets/v4_music.wav', releaseId: 'V4' },
      use: { path: 'artifacts/edit_decisions.json', cutId: 'mus-01', role: 'music' },
    });

    const sha = commitAll(fx.repoDir, 'V5 snapshot');
    git(fx.repoDir, ['tag', 'V5', sha]);

    const res1 = await runCli(['show', 'V5', '--repo', fx.repoDir, '--json'], { env: { ...process.env, HOME: fx.homeDir } });
    assert.equal(res1.exitCode, 0, res1.stderr);
    const parsed1 = JSON.parse(res1.stdout) as ReturnType<typeof showRevision>;

    const byId = Object.fromEntries(parsed1.items.map((it) => [it.id, it]));
    assert.equal(byId['cut-01']!.provenance.sourceReleaseId, 'V4');
    assert.equal(byId['cut-02']!.provenance.sourceReleaseId, 'V2');
    assert.equal(byId['cut-03']!.provenance.sourceReleaseId, 'V3');
    assert.equal(byId['nar-01']!.provenance.sourceReleaseId, 'V1');
    assert.equal(byId['mus-01']!.provenance.sourceReleaseId, 'V4');
    for (const item of parsed1.items) {
      assert.equal(item.provenance.confidence, 'verified');
      assert.ok(item.provenance.basis.includes(sha.slice(0, 7)));
    }

    // Remove ~/.videoflow and verify output is byte-identical.
    fs.rmSync(path.join(fx.homeDir, '.videoflow'), { recursive: true, force: true });
    const res2 = await runCli(['show', 'V5', '--repo', fx.repoDir, '--json'], { env: { ...process.env, HOME: fx.homeDir } });
    assert.equal(res2.exitCode, 0);
    assert.equal(res2.stdout, res1.stdout);
  } finally {
    fx.cleanup();
  }
});
