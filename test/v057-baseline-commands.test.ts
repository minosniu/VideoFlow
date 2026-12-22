import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const VF_CLI = path.join(ROOT, 'dist', 'cli.js');
const MAKE_GRAPH = path.join(ROOT, 'scripts', 'acceptance', 'make-release-graph.mjs');

interface GraphFixture {
  repoDir: string;
  projectId: string;
  homeDir: string;
  cleanup: () => void;
}

function createGraphFixture(): GraphFixture {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-baseline-repo-'));
  fs.rmSync(outDir, { recursive: true, force: true });
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-baseline-home-'));
  const raw = execFileSync(process.execPath, [MAKE_GRAPH, '--out', outDir], {
    encoding: 'utf8',
    env: { ...process.env, VIDEOFLOW_HOME: homeDir },
    timeout: 60_000,
  });
  const parsed = JSON.parse(raw) as { repoDir: string; projectId: string };
  return {
    repoDir: parsed.repoDir,
    projectId: parsed.projectId,
    homeDir,
    cleanup: () => {
      if (parsed.repoDir) fs.rmSync(parsed.repoDir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    },
  };
}

function runVf(args: string[], homeDir: string) {
  return spawnSync(process.execPath, [VF_CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, VIDEOFLOW_HOME: homeDir },
    timeout: 30_000,
  });
}

function snapshotTree(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(rootDir)) return out;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full);
      if (entry.isDirectory()) {
        out[rel + '/'] = 'dir';
        walk(full);
      } else if (entry.isFile()) {
        const hash = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        out[rel] = hash;
      } else {
        out[rel] = 'other';
      }
    }
  };
  walk(rootDir);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

test('v057-baseline: help, version, and removed command dispatch', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-home-'));
  try {
    const ver = runVf(['--version'], tmpHome);
    assert.equal(ver.status, 0);
    assert.equal(ver.stdout.trim(), '0.5.6');

    const help = runVf(['--help'], tmpHome);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /vf releases/);
    assert.match(help.stdout, /vf snapshots/);
    assert.match(help.stdout, /vf remix plan/);
    assert.doesNotMatch(help.stdout, /evidence-import/);
    assert.doesNotMatch(help.stdout, /--source/);

    const gui = runVf(['gui', '--json'], tmpHome);
    assert.equal(gui.status, 4);
    const guiErr = JSON.parse(gui.stdout) as { ok: boolean; code?: string };
    assert.equal(guiErr.ok, false);
    assert.equal(guiErr.code, 'VALIDATION');

    const tui = runVf(['tui', '--json'], tmpHome);
    assert.equal(tui.status, 4);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v057-baseline: query commands, hidden modes, and zero-write snapshots across 5 scenarios', () => {
  const fx = createGraphFixture();
  const gitDir = path.join(fx.repoDir, '.git');
  try {
    // 1. Cold start / missing index
    const coldHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-cold-'));
    try {
      const homeBefore = snapshotTree(coldHome);
      const gitBefore = snapshotTree(gitDir);

      const releasesRes = runVf(['releases', '--repo', fx.repoDir, '--project', fx.projectId, '--json'], coldHome);
      assert.equal(releasesRes.status, 0, releasesRes.stderr);
      const releases = JSON.parse(releasesRes.stdout) as { items: Array<{ releaseId: string; snapshotSha: string }> };
      assert.ok(Array.isArray(releases.items) && releases.items.length >= 2);
      const target = releases.items[releases.items.length - 1]!.releaseId;

      const mermaidRes = runVf(['releases', '--repo', fx.repoDir, '--project', fx.projectId, '--mermaid'], coldHome);
      assert.equal(mermaidRes.status, 0, mermaidRes.stderr);
      assert.match(mermaidRes.stdout, /^flowchart /m);

      const snapsRes = runVf(['snapshots', '--repo', fx.repoDir, '--project', fx.projectId, '--json'], coldHome);
      assert.equal(snapsRes.status, 0, snapsRes.stderr);
      const snaps = JSON.parse(snapsRes.stdout) as { snapshots: Array<{ sha: string }>; edges: unknown[] };
      assert.ok(snaps.snapshots.length > 0);
      assert.ok(Array.isArray(snaps.edges));

      const assetsRes = runVf(['assets', '--repo', fx.repoDir, '--project', fx.projectId, '--at', target, '--json'], coldHome);
      assert.equal(assetsRes.status, 0, assetsRes.stderr);

      const verifyRes = runVf(['release', 'verify', '--repo', fx.repoDir, '--release', target, '--json'], coldHome);
      assert.equal(verifyRes.status, 0, verifyRes.stderr);

      const sceneRes = runVf(
        ['trace', '--repo', fx.repoDir, '--project', fx.projectId, '--scene', 'scene-01', '--history', '--json'],
        coldHome,
      );
      assert.equal(sceneRes.status, 0, sceneRes.stderr);

      // Hidden mode: diff --at <ref> --parent 1
      const diffRes = runVf(
        ['diff', '--repo', fx.repoDir, '--project', fx.projectId, '--at', target, '--parent', '1', '--json'],
        coldHome,
      );
      assert.equal(diffRes.status, 0, diffRes.stderr);
      const diffJson = JSON.parse(diffRes.stdout) as { items: unknown[] };
      assert.ok(Array.isArray(diffJson.items));

      // Hidden mode: trace --source (single-level & multi-level)
      const traceRes = runVf(
        ['trace', '--repo', fx.repoDir, '--project', fx.projectId, '--source', 'scene-01', '--at', target, '--json'],
        coldHome,
      );
      assert.equal(traceRes.status, 0, traceRes.stderr);
      const traceJson = JSON.parse(traceRes.stdout) as { format: number; source: string; hits: unknown[] };
      assert.equal(traceJson.format, 1);
      assert.equal(traceJson.source, 'scene-01');
      assert.ok(Array.isArray(traceJson.hits));

      const traceMultiRes = runVf(
        ['trace', '--repo', fx.repoDir, '--project', fx.projectId, '--source', 'scene-01', '--direction', 'both', '--depth', '2', '--at', target, '--json'],
        coldHome,
      );
      assert.equal(traceMultiRes.status, 0, traceMultiRes.stderr);
      const traceMultiJson = JSON.parse(traceMultiRes.stdout) as { levels: unknown[] };
      assert.ok(Array.isArray(traceMultiJson.levels));

      assert.deepEqual(snapshotTree(coldHome), homeBefore, 'cold-start Q commands must not write to VIDEOFLOW_HOME');
      assert.deepEqual(snapshotTree(gitDir), gitBefore, 'cold-start Q commands must not write to .git');

      // 2. Failure paths
      const badMermaid = runVf(['releases', '--repo', fx.repoDir, '--project', fx.projectId, '--mermaid', '--json'], coldHome);
      assert.equal(badMermaid.status, 4);
      const badDiff = runVf(['diff', '--repo', fx.repoDir, '--project', fx.projectId, '--at', target, '--parent', '0', '--json'], coldHome);
      assert.equal(badDiff.status, 4);
      const badAssets = runVf(['assets', '--repo', fx.repoDir, '--project', fx.projectId, '--at', target, '--relation', 'invalid', '--json'], coldHome);
      assert.equal(badAssets.status, 4);
      const missingAttempt = runVf(['attempt', 'status', '--project', fx.projectId, '--attempt', 'does-not-exist', '--json'], coldHome);
      assert.notEqual(missingAttempt.status, 0);
      assert.deepEqual(snapshotTree(coldHome), homeBefore, 'failure-path Q commands must not write to VIDEOFLOW_HOME');
      assert.deepEqual(snapshotTree(gitDir), gitBefore, 'failure-path Q commands must not write to .git');
    } finally {
      fs.rmSync(coldHome, { recursive: true, force: true });
    }

    // 3. Stale index scenario (rebuild index, add ref, query)
    const rebuildRes = runVf(['index', 'rebuild', '--repo', fx.repoDir, '--project', fx.projectId, '--json'], fx.homeDir);
    assert.equal(rebuildRes.status, 0, rebuildRes.stderr);
    const indexDir = path.join(fx.homeDir, 'projects', fx.projectId);
    assert.ok(fs.existsSync(path.join(indexDir, 'index.sqlite')), 'index.sqlite should exist after rebuild');

    // Add a harmless tag to make refsDigest stale
    execFileSync('git', ['tag', 'v057-stale-marker', 'HEAD'], { cwd: fx.repoDir });
    const homeBeforeStale = snapshotTree(fx.homeDir);
    const gitBeforeStale = snapshotTree(gitDir);
    const staleSnaps = runVf(['snapshots', '--repo', fx.repoDir, '--project', fx.projectId, '--json'], fx.homeDir);
    assert.equal(staleSnaps.status, 0, staleSnaps.stderr);
    assert.deepEqual(snapshotTree(fx.homeDir), homeBeforeStale, 'stale-index snapshots must not write to VIDEOFLOW_HOME');
    assert.deepEqual(snapshotTree(gitDir), gitBeforeStale, 'stale-index snapshots must not write to .git');

    // 4. Corrupt index scenario (invalid index.json & invalid index.sqlite)
    const corruptHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-corrupt-'));
    try {
      const corruptDir = path.join(corruptHome, 'projects', fx.projectId);
      fs.mkdirSync(corruptDir, { recursive: true });
      fs.writeFileSync(path.join(corruptDir, 'index.json'), '{not valid json', 'utf8');
      const corruptJsonBefore = snapshotTree(corruptHome);
      const corruptJsonRes = runVf(['snapshots', '--repo', fx.repoDir, '--project', fx.projectId, '--json'], corruptHome);
      assert.equal(corruptJsonRes.status, 1, 'corrupt index.json exits with GENERIC (1) in v0.5.6');
      assert.deepEqual(snapshotTree(corruptHome), corruptJsonBefore, 'corrupt index.json query must not write to VIDEOFLOW_HOME');

      fs.rmSync(path.join(corruptDir, 'index.json'), { force: true });
      fs.writeFileSync(path.join(corruptDir, 'index.sqlite'), 'not a sqlite database', 'utf8');
      const corruptSqliteBefore = snapshotTree(corruptHome);
      const corruptSqliteRes = runVf(['snapshots', '--repo', fx.repoDir, '--project', fx.projectId, '--json'], corruptHome);
      assert.equal(corruptSqliteRes.status, 1, 'corrupt index.sqlite exits with GENERIC (1) in v0.5.6');
      assert.deepEqual(snapshotTree(corruptHome), corruptSqliteBefore, 'corrupt index.sqlite query must not write to VIDEOFLOW_HOME');
    } finally {
      fs.rmSync(corruptHome, { recursive: true, force: true });
    }
  } finally {
    fx.cleanup();
  }
});
