import assert from 'node:assert/strict';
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
  const raw = execFileSync(process.execPath, [MAKE_GRAPH, '--out', outDir], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  const parsed = JSON.parse(raw) as { repoDir: string; projectId: string; homeDir: string };
  return {
    repoDir: parsed.repoDir,
    projectId: parsed.projectId,
    homeDir: parsed.homeDir,
    cleanup: () => {
      if (parsed.repoDir) fs.rmSync(parsed.repoDir, { recursive: true, force: true });
      if (parsed.homeDir) fs.rmSync(parsed.homeDir, { recursive: true, force: true });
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

test('v057-baseline: help and version output', () => {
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
    // Hidden modes are intentionally absent from v0.5.6 help output
    assert.doesNotMatch(help.stdout, /evidence-import/);
    assert.doesNotMatch(help.stdout, /--source/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v057-baseline: query commands JSON shapes and hidden modes on V1..V5 graph', () => {
  const fx = createGraphFixture();
  try {
    const releasesRes = runVf(['releases', '--repo', fx.repoDir, '--project', fx.projectId, '--json'], fx.homeDir);
    assert.equal(releasesRes.status, 0, releasesRes.stderr);
    const releases = JSON.parse(releasesRes.stdout) as { items: Array<{ releaseId: string; snapshotSha: string }> };
    assert.ok(Array.isArray(releases.items) && releases.items.length >= 2);

    const mermaidRes = runVf(['releases', '--repo', fx.repoDir, '--project', fx.projectId, '--mermaid'], fx.homeDir);
    assert.equal(mermaidRes.status, 0, mermaidRes.stderr);
    assert.match(mermaidRes.stdout, /^flowchart /m);

    const mermaidJsonRes = runVf(
      ['releases', '--repo', fx.repoDir, '--project', fx.projectId, '--mermaid', '--json'],
      fx.homeDir,
    );
    assert.notEqual(mermaidJsonRes.status, 0);
    const mermaidErr = JSON.parse(mermaidJsonRes.stdout) as { ok: boolean; error?: { code?: string } };
    assert.equal(mermaidErr.ok, false);

    // Cold-start snapshots without rebuilding index must still succeed without creating index.sqlite
    const coldHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-cold-'));
    try {
      const snapsRes = runVf(['snapshots', '--repo', fx.repoDir, '--project', fx.projectId, '--json'], coldHome);
      assert.equal(snapsRes.status, 0, snapsRes.stderr);
      const snaps = JSON.parse(snapsRes.stdout) as { snapshots: Array<{ sha: string }>; edges: unknown[] };
      assert.ok(snaps.snapshots.length > 0);
      assert.ok(Array.isArray(snaps.edges));
      const indexPath = path.join(coldHome, 'projects', fx.projectId, 'index.sqlite');
      assert.equal(fs.existsSync(indexPath), false, 'snapshots must not silently create index.sqlite');
    } finally {
      fs.rmSync(coldHome, { recursive: true, force: true });
    }

    // Hidden mode: diff --at <ref> --parent 1
    const target = releases.items[releases.items.length - 1]!.releaseId;
    const diffRes = runVf(
      ['diff', '--repo', fx.repoDir, '--project', fx.projectId, '--at', target, '--parent', '1', '--json'],
      fx.homeDir,
    );
    assert.equal(diffRes.status, 0, diffRes.stderr);
    const diffJson = JSON.parse(diffRes.stdout) as { items: unknown[] };
    assert.ok(Array.isArray(diffJson.items));

    // Hidden mode validation failure: --parent 0
    const badDiff = runVf(
      ['diff', '--repo', fx.repoDir, '--project', fx.projectId, '--at', target, '--parent', '0', '--json'],
      fx.homeDir,
    );
    assert.notEqual(badDiff.status, 0);

    // Hidden mode: trace --source
    const traceRes = runVf(
      ['trace', '--repo', fx.repoDir, '--project', fx.projectId, '--source', 'scene-01', '--at', target, '--json'],
      fx.homeDir,
    );
    assert.equal(traceRes.status, 0, traceRes.stderr);
    const traceJson = JSON.parse(traceRes.stdout) as { format: number; source: string; hits: unknown[] };
    assert.equal(traceJson.format, 1);
    assert.equal(traceJson.source, 'scene-01');
    assert.ok(Array.isArray(traceJson.hits));
  } finally {
    fx.cleanup();
  }
});
