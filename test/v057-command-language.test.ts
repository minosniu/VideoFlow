import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { runCli } from '../src/cli.js';
import { COMMAND_REGISTRY, isValidControlledName } from '../src/commands/registry.js';

const ROOT = path.resolve(process.cwd());
const MAKE_GRAPH = path.join(ROOT, 'scripts/acceptance/make-release-graph.mjs');

function makeTempGraph(): { root: string; repoDir: string; homeDir: string; projectId: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v057-lang-'));
  const raw = execFileSync(process.execPath, [MAKE_GRAPH, '--out', root], { encoding: 'utf8' });
  const parsed = JSON.parse(raw) as { repoDir: string; homeDir: string; projectId: string };
  return { root, ...parsed };
}

test('command registry obeys controlled verb table and Q read-only effects', () => {
  const seen = new Set<string>();
  for (const def of COMMAND_REGISTRY) {
    assert.equal(seen.has(def.name), false, `duplicate command ${def.name}`);
    seen.add(def.name);
    const check = isValidControlledName(def.name);
    assert.equal(check.ok, true, check.reason);
    if (def.category === 'Q') {
      assert.deepEqual(def.effects, ['read'], `Q command ${def.name} must only declare read effect`);
    }
  }
  assert.equal(isValidControlledName('bogus-command').ok, false);
  assert.equal(isValidControlledName('list-release').ok, false);
  assert.equal(isValidControlledName('release-create').ok, false);
});

test('migration doc lists every canonical command in COMMAND_REGISTRY', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs/v0.5.7/migration.md'), 'utf8');
  for (const def of COMMAND_REGISTRY) {
    assert.ok(doc.includes(`\`${def.name}\``), `migration.md missing ${def.name}`);
  }
});

test('vf --help renders flat canonical commands grouped by task', async () => {
  const res = await runCli(['--help']);
  assert.equal(res.exitCode, 0);
  for (const name of ['list-releases', 'list-assets', 'switch-workspace', 'get-release-graph']) {
    assert.ok(res.stdout.includes(name), `--help missing ${name}`);
  }
  assert.equal(res.stdout.includes('vf release create'), false);
});

test('per-command help shows effects, warning, and legacy replacement', async () => {
  const canonicalHelp = await runCli(['consume-checkpoint-approval', '--help']);
  assert.equal(canonicalHelp.exitCode, 0);
  assert.ok(canonicalHelp.stdout.includes('write-project-state'));
  assert.ok(canonicalHelp.stdout.includes('WARNING:'));

  const legacyHelp = await runCli(['remix', 'checkpoint-verify', '--help']);
  assert.equal(legacyHelp.exitCode, 0);
  assert.ok(legacyHelp.stdout.includes('consume-checkpoint-approval'));
  assert.ok(legacyHelp.stdout.includes('write-project-state'));
  assert.ok(legacyHelp.stdout.includes('WARNING:'));
});

test('conflicting renamed and legacy flags are rejected before execution', async () => {
  const r1 = await runCli(['create-release', '--request', 'old-id', '--request-id', 'new-id']);
  assert.equal(r1.exitCode, 4);
  assert.ok(r1.stderr.includes('Conflicting flags'));

  const r2 = await runCli(['hand-off-task', '--from', 'alice', '--from-owner', 'bob']);
  assert.equal(r2.exitCode, 4);
  assert.ok(r2.stderr.includes('Conflicting flags'));

  const r3 = await runCli(['get-release-graph', '--repo', '.', '--project', 'demo', '--mermaid', '--format', 'json']);
  assert.equal(r3.exitCode, 4);

  const r4 = await runCli(['releases', '--repo', '.', '--project', 'demo', '--mermaid', '--json']);
  assert.equal(r4.exitCode, 4);
  assert.ok(r4.stderr.includes('--mermaid cannot be combined with --json'));
});

test('new and legacy aliases match across two independent equivalent repos and get-release-graph composes with list-assets', async () => {
  const g1 = makeTempGraph();
  const g2 = makeTempGraph();
  try {
    const newReleases = await runCli(['list-releases', '--repo', g1.repoDir, '--project', g1.projectId, '--json'], {
      homeDir: g1.homeDir,
    });
    const oldReleases = await runCli(['releases', '--repo', g2.repoDir, '--project', g2.projectId, '--json'], {
      homeDir: g2.homeDir,
    });
    assert.equal(newReleases.exitCode, 0);
    assert.equal(oldReleases.exitCode, 0);
    const nr = JSON.parse(newReleases.stdout) as { projectId: string; items: Array<{ releaseId: string; finalPath: string }> };
    const or = JSON.parse(oldReleases.stdout) as { projectId: string; items: Array<{ releaseId: string; finalPath: string }> };
    assert.equal(nr.projectId, or.projectId);
    assert.deepEqual(
      nr.items.map((i) => ({ releaseId: i.releaseId, finalPath: i.finalPath })),
      or.items.map((i) => ({ releaseId: i.releaseId, finalPath: i.finalPath })),
    );

    const oldReleasesSame = await runCli(['releases', '--repo', g1.repoDir, '--project', g1.projectId, '--json'], {
      homeDir: g1.homeDir,
    });
    assert.equal(newReleases.stdout, oldReleasesSame.stdout);

    const newMmd = await runCli(
      ['get-release-graph', '--repo', g1.repoDir, '--project', g1.projectId, '--format', 'mermaid'],
      { homeDir: g1.homeDir },
    );
    const oldMmd = await runCli(
      ['releases', '--repo', g1.repoDir, '--project', g1.projectId, '--mermaid'],
      { homeDir: g1.homeDir },
    );
    assert.equal(newMmd.exitCode, 0);
    assert.equal(oldMmd.exitCode, 0);
    assert.equal(newMmd.stdout, oldMmd.stdout);
    assert.equal(newMmd.stderr, oldMmd.stderr);

    const graphRes = await runCli(
      ['get-release-graph', '--repo', g1.repoDir, '--project', g1.projectId, '--json'],
      { homeDir: g1.homeDir },
    );
    assert.equal(graphRes.exitCode, 0);
    const graph = JSON.parse(graphRes.stdout) as {
      nodes: Array<{ releaseId: string; snapshotSha: string }>;
      solidEdges: unknown[];
      dashedEdges: unknown[];
      diagnostics: unknown[];
      generation: number;
      current: unknown;
      active: unknown;
    };
    assert.ok(Array.isArray(graph.nodes) && graph.nodes.length >= 2);
    assert.ok(Array.isArray(graph.solidEdges));
    assert.ok(Array.isArray(graph.dashedEdges));
    assert.ok(typeof graph.generation === 'number');
    assert.ok('current' in graph);
    assert.ok(Array.isArray(graph.diagnostics));

    const v2 = graph.nodes.find((n) => n.releaseId === 'V2') ?? graph.nodes[0]!;
    const newAssets = await runCli(['list-assets', '--repo', g1.repoDir, '--at', v2.snapshotSha, '--json'], {
      homeDir: g1.homeDir,
    });
    const oldAssets = await runCli(['assets', '--repo', g1.repoDir, '--at', v2.snapshotSha, '--json'], {
      homeDir: g1.homeDir,
    });
    assert.equal(newAssets.exitCode, 0);
    assert.equal(oldAssets.exitCode, 0);
    assert.equal(newAssets.stdout, oldAssets.stdout);
  } finally {
    fs.rmSync(g1.root, { recursive: true, force: true });
    fs.rmSync(g2.root, { recursive: true, force: true });
  }
});
