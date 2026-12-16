import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyExactAlign,
  createPickerState,
  movePickerCursor,
  parseArgs,
  runCli,
  targetAssetsFromPicker,
  targetAssetsFromPlan,
  togglePickerRow,
  type CliResult,
} from '../src/cli.js';
import { createEngine } from '../src/engine.js';
import { EXIT_CODE } from '../src/errors.js';
import type { AssetDiffEntry, CasDigest } from '../src/types.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLT_GIT_BIN = '/Library/Developer/CommandLineTools/usr/bin';
const CLT_GIT_EXEC = '/Library/Developer/CommandLineTools/usr/libexec/git-core';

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
const MOCK_AGENT = path.join(REPO_DIR, 'test', 'fixtures', 'mock-agent.mjs');
const DIST_CLI = path.join(REPO_DIR, 'dist', 'cli.js');

function ensureGitOnPath(): void {
  if (fs.existsSync(path.join(CLT_GIT_BIN, 'git'))) {
    const parts = (process.env.PATH ?? '').split(path.delimiter);
    if (parts[0] !== CLT_GIT_BIN) {
      process.env.PATH = `${CLT_GIT_BIN}${path.delimiter}${process.env.PATH ?? ''}`;
    }
    if (!process.env.GIT_EXEC_PATH && fs.existsSync(CLT_GIT_EXEC)) {
      process.env.GIT_EXEC_PATH = CLT_GIT_EXEC;
    }
  }
}

ensureGitOnPath();

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root: string, rel: string, contents: string): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
}

function readRel(root: string, rel: string): string {
  return fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
}

function existsRel(root: string, rel: string): boolean {
  return fs.existsSync(path.join(root, ...rel.split('/')));
}

function digest(hexChar: string): CasDigest {
  return `sha256:${hexChar.repeat(64)}`;
}

function writeMockConfig(homeDir: string): void {
  writeRel(
    homeDir,
    'config.json',
    `${JSON.stringify(
      {
        defaultAgent: 'mock',
        agents: {
          mock: {
            cmd: process.execPath,
            args: [
              MOCK_AGENT,
              '--chunk-delay-ms',
              '0',
              '--write-outputs-from-prompt',
              '--dump-prompt',
              '.vf/last-prompt.txt',
              '--prompt',
              '{{prompt}}',
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
}

async function vf(
  homeDir: string,
  args: string[],
  repoDir = REPO_DIR,
): Promise<CliResult> {
  return runCli(args, { homeDir, repoDir, isTTY: false });
}

function parseSnapshotId(stdout: string): string {
  const match = /Snapshot (snap-\d{8}-\d{6}-[0-9a-f]{4})/.exec(stdout);
  assert.ok(match?.[1], `Expected snapshot id in: ${stdout}`);
  return match[1];
}

function parseHeadId(stdout: string): string {
  const match = /^HEAD: (snap-\d{8}-\d{6}-[0-9a-f]{4})$/m.exec(stdout);
  assert.ok(match?.[1], `Expected HEAD id in: ${stdout}`);
  return match[1];
}

function projectDir(homeDir: string, projectId: string): string {
  return path.join(homeDir, 'projects', projectId);
}

describe('parseArgs and checkout picker', () => {
  it('parses keep paths, exact, force, and message flags', () => {
    const parsed = parseArgs([
      'checkout',
      'demo',
      'snap-20261216-010203-abcd',
      '--keep',
      'assets/audio/extra.wav',
      'assets/generated/shot.png',
      '--force',
    ]);
    assert.equal(parsed.command, 'checkout');
    assert.deepEqual(parsed.positional, ['demo', 'snap-20261216-010203-abcd']);
    assert.deepEqual(parsed.flags.keep, [
      'assets/audio/extra.wav',
      'assets/generated/shot.png',
    ]);
    assert.equal(parsed.flags.force, true);
    assert.equal(parsed.flags.exact, false);
  });

  it('builds exact and keep target asset maps from a checkout plan', () => {
    const current = digest('1');
    const target = digest('2');
    const extra = digest('3');
    const plan = {
      dirty: false,
      target: {
        id: 'snap-20261216-010203-abcd',
        parent: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        label: 'v1',
        workflowId: 'animated-explainer',
        workflowCommit: 'a'.repeat(40),
        currentStage: 'assets',
        stateFiles: {},
        assets: { 'assets/generated/shot.png': target },
      },
      diffs: [
        {
          path: 'assets/generated/shot.png',
          status: 'modified',
          currentDigest: current,
          targetDigest: target,
        },
        {
          path: 'assets/audio/extra.wav',
          status: 'only_current',
          currentDigest: extra,
        },
      ] satisfies AssetDiffEntry[],
    };
    assert.deepEqual(targetAssetsFromPlan(plan, { exact: true }), {
      'assets/generated/shot.png': target,
    });
    assert.deepEqual(
      targetAssetsFromPlan(plan, { keep: ['assets/audio/extra.wav'] }),
      {
        'assets/generated/shot.png': target,
        'assets/audio/extra.wav': extra,
      },
    );
  });

  it('toggles keep/version, exact-aligns, and confirms picker rows', () => {
    const diffs: AssetDiffEntry[] = [
      {
        path: 'assets/audio/extra.wav',
        status: 'only_current',
        currentDigest: digest('a'),
      },
      {
        path: 'assets/generated/shot.png',
        status: 'modified',
        currentDigest: digest('b'),
        targetDigest: digest('c'),
      },
    ];
    let state = createPickerState(diffs);
    state = togglePickerRow(state);
    state = movePickerCursor(state, 1);
    state = togglePickerRow(state);
    const plan = {
      dirty: false,
      target: {
        id: 'snap-1',
        parent: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        label: 'v1',
        workflowId: 'animated-explainer',
        workflowCommit: 'a'.repeat(40),
        currentStage: 'assets',
        stateFiles: {},
        assets: { 'assets/generated/shot.png': digest('c') },
      },
      diffs,
    };
    assert.deepEqual(targetAssetsFromPicker(plan, state), {
      'assets/generated/shot.png': digest('b'),
      'assets/audio/extra.wav': digest('a'),
    });
    state = applyExactAlign(state);
    assert.deepEqual(targetAssetsFromPicker(plan, state), {
      'assets/generated/shot.png': digest('c'),
    });
  });
});

describe('VideoFlowEngine + vf CLI Stage 1 loop', { concurrency: 1 }, () => {
  let homeDir: string;
  let demo: string;
  let initHead: string;
  let v1: string;
  let v2: string;
  let derived: string;

  before(async () => {
    homeDir = makeTempDir('vf-t4-home-');
    writeMockConfig(homeDir);
    demo = projectDir(homeDir, 'demo');
  });

  after(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('lists animated-explainer from vf workflows', async () => {
    const result = await vf(homeDir, ['workflows']);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /animated-explainer/);
    assert.match(result.stdout, /research, script, assets, render/);
  });

  it('inits demo, locks workflowCommit, and writes the OpenMontage layout plus a root snapshot', async () => {
    const result = await vf(homeDir, [
      'init',
      'demo',
      '--workflow',
      'animated-explainer',
    ]);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /Created project demo/);
    assert.match(result.stdout, /workflow: animated-explainer/);
    assert.match(result.stdout, /stage: research/);
    initHead = parseHeadId(result.stdout);
    assert.ok(existsRel(demo, 'brief.txt'));
    assert.ok(fs.statSync(path.join(demo, 'pipeline')).isDirectory());
    assert.ok(fs.statSync(path.join(demo, 'metadata')).isDirectory());
    assert.ok(fs.statSync(path.join(demo, 'assets')).isDirectory());
    assert.ok(fs.statSync(path.join(demo, 'renders')).isDirectory());
    assert.ok(fs.statSync(path.join(demo, '.vf', 'snapshots')).isDirectory());
    const meta = JSON.parse(readRel(demo, '.vf/project.json')) as {
      workflowCommit: string;
      headSnapshotId: string;
      currentStage: string;
    };
    assert.match(meta.workflowCommit, /^[0-9a-f]{40}$/);
    assert.equal(meta.headSnapshotId, initHead);
    assert.equal(meta.currentStage, 'research');
    assert.ok(existsRel(demo, `.vf/snapshots/${initHead}.json`));
  });

  it('runs research (auto, snapshot false), writes outputs, and advances to script without a required extra snapshot', async () => {
    const snapsBefore = (await vf(homeDir, ['snaps', 'demo'])).stdout;
    const result = await vf(homeDir, ['run', 'demo', 'do research']);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /Advanced to script/);
    assert.ok(existsRel(demo, 'metadata/research.json'));
    assert.ok(existsRel(demo, 'metadata/proposal.json'));
    const meta = JSON.parse(readRel(demo, '.vf/project.json')) as {
      currentStage: string;
      headSnapshotId: string;
    };
    assert.equal(meta.currentStage, 'script');
    assert.equal(meta.headSnapshotId, initHead);
    const snapsAfter = (await vf(homeDir, ['snaps', 'demo'])).stdout;
    assert.equal(snapsAfter, snapsBefore);
  });

  it('runs script (human), stays on script, then vf next snapshots and advances to assets', async () => {
    const run = await vf(homeDir, ['run', 'demo', 'write script']);
    assert.equal(run.exitCode, 0, run.stderr);
    assert.match(run.stdout, /Gate is human/);
    assert.ok(existsRel(demo, 'metadata/script.json'));
    assert.ok(existsRel(demo, 'metadata/scene_plan.json'));
    let meta = JSON.parse(readRel(demo, '.vf/project.json')) as {
      currentStage: string;
    };
    assert.equal(meta.currentStage, 'script');

    const next = await vf(homeDir, ['next', 'demo']);
    assert.equal(next.exitCode, 0, next.stderr);
    assert.match(next.stdout, /Advanced from script to assets/);
    meta = JSON.parse(readRel(demo, '.vf/project.json')) as {
      currentStage: string;
    };
    assert.equal(meta.currentStage, 'assets');
  });

  it('snaps v1 after assets, then v2 after extra/overwritten assets', async () => {
    const generate = await vf(homeDir, ['run', 'demo', 'generate assets']);
    assert.equal(generate.exitCode, 0, generate.stderr);
    assert.ok(existsRel(demo, 'metadata/asset_manifest.json'));
    writeRel(demo, 'assets/audio/scene_01.wav', 'audio-v1');
    writeRel(demo, 'assets/generated/shot_01.png', 'shot-v1');
    const snap1 = await vf(homeDir, ['snap', 'demo', '-m', 'v1']);
    assert.equal(snap1.exitCode, 0, snap1.stderr);
    v1 = parseSnapshotId(snap1.stdout);

    writeRel(demo, 'assets/audio/extra.wav', 'audio-extra');
    writeRel(demo, 'assets/generated/shot_01.png', 'shot-v2');
    const snap2 = await vf(homeDir, ['snap', 'demo', '-m', 'v2']);
    assert.equal(snap2.exitCode, 0, snap2.stderr);
    v2 = parseSnapshotId(snap2.stdout);
    assert.notEqual(v1, v2);
  });

  it('checks out v1 --exact, deletes extras, restores v1, and points HEAD at v1', async () => {
    const result = await vf(homeDir, ['checkout', 'demo', v1, '--exact']);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /HEAD points at the target snapshot/);
    assert.equal(readRel(demo, 'assets/generated/shot_01.png'), 'shot-v1');
    assert.equal(existsRel(demo, 'assets/audio/extra.wav'), false);
    const meta = JSON.parse(readRel(demo, '.vf/project.json')) as {
      headSnapshotId: string;
      status: string;
    };
    assert.equal(meta.headSnapshotId, v1);
    const snaps = await vf(homeDir, ['snaps', 'demo']);
    assert.match(snaps.stdout, new RegExp(`${v1}  v1 \\[HEAD\\]`));
  });

  it('returns to v2, then checks out v1 --keep extra.wav and derives S_new', async () => {
    const back = await vf(homeDir, ['checkout', 'demo', v2, '--exact']);
    assert.equal(back.exitCode, 0, back.stderr);
    assert.equal(readRel(demo, 'assets/audio/extra.wav'), 'audio-extra');
    assert.equal(readRel(demo, 'assets/generated/shot_01.png'), 'shot-v2');

    const kept = await vf(homeDir, [
      'checkout',
      'demo',
      v1,
      '--keep',
      'assets/audio/extra.wav',
    ]);
    assert.equal(kept.exitCode, 0, kept.stderr);
    assert.match(kept.stdout, /Derived /);
    const match = /Derived (snap-\d{8}-\d{6}-[0-9a-f]{4})/.exec(kept.stdout);
    assert.ok(match?.[1]);
    derived = match[1];
    assert.equal(readRel(demo, 'assets/audio/extra.wav'), 'audio-extra');
    assert.equal(readRel(demo, 'assets/generated/shot_01.png'), 'shot-v1');
    const snapJson = JSON.parse(
      readRel(demo, `.vf/snapshots/${derived}.json`),
    ) as { parent: string; assets: Record<string, string> };
    assert.equal(snapJson.parent, v1);
    assert.ok(snapJson.assets['assets/audio/extra.wav']);
    const meta = JSON.parse(readRel(demo, '.vf/project.json')) as {
      headSnapshotId: string;
    };
    assert.equal(meta.headSnapshotId, derived);
  });

  it('includes the kept extra.wav path in the next vf run prompt', async () => {
    const result = await vf(homeDir, ['run', 'demo', 'reuse kept audio']);
    assert.equal(result.exitCode, 0, result.stderr);
    const prompt = readRel(demo, '.vf/last-prompt.txt');
    assert.match(prompt, /assets\/audio\/extra\.wav/);
  });

  it('dry-runs and applies gc without dropping v1 or S_new objects', async () => {
    const engine = createEngine({ homeDir, repoDir: REPO_DIR });
    const orphanFile = path.join(homeDir, 'orphan.bin');
    fs.writeFileSync(orphanFile, 'not-in-any-snapshot');
    const orphanDigest = await engine.cas.put(orphanFile);

    const dry = await vf(homeDir, ['gc']);
    assert.equal(dry.exitCode, 0, dry.stderr);
    assert.match(dry.stdout, /Dry run/);
    assert.match(dry.stdout, new RegExp(orphanDigest));

    const apply = await vf(homeDir, ['gc', '--apply']);
    assert.equal(apply.exitCode, 0, apply.stderr);
    assert.match(apply.stdout, /Deleted /);
    assert.equal(engine.cas.exists(orphanDigest), false);

    const v1Snap = JSON.parse(readRel(demo, `.vf/snapshots/${v1}.json`)) as {
      stateFiles: Record<string, string>;
      assets: Record<string, string>;
    };
    const derivedSnap = JSON.parse(
      readRel(demo, `.vf/snapshots/${derived}.json`),
    ) as {
      stateFiles: Record<string, string>;
      assets: Record<string, string>;
    };
    for (const digestValue of [
      ...Object.values(v1Snap.stateFiles),
      ...Object.values(v1Snap.assets),
      ...Object.values(derivedSnap.stateFiles),
      ...Object.values(derivedSnap.assets),
    ]) {
      assert.equal(engine.cas.exists(digestValue as CasDigest), true, digestValue);
    }
  });

  it('marks the project completed on the last vf next, then restores active on checkout', async () => {
    const toRender = await vf(homeDir, ['next', 'demo']);
    assert.equal(toRender.exitCode, 0, toRender.stderr);
    assert.match(toRender.stdout, /Advanced from assets to render/);
    writeRel(demo, 'renders/final.mp4', 'final-bytes');
    const complete = await vf(homeDir, ['next', 'demo']);
    assert.equal(complete.exitCode, 0, complete.stderr);
    assert.match(complete.stdout, /Project completed/);
    let meta = JSON.parse(readRel(demo, '.vf/project.json')) as {
      status: string;
      currentStage: string;
      completedAt?: string;
    };
    assert.equal(meta.status, 'completed');
    assert.ok(meta.completedAt);

    const rollback = await vf(homeDir, ['checkout', 'demo', v1, '--exact', '--force']);
    assert.equal(rollback.exitCode, 0, rollback.stderr);
    meta = JSON.parse(readRel(demo, '.vf/project.json')) as {
      status: string;
      currentStage: string;
      completedAt?: string;
    };
    assert.equal(meta.status, 'active');
    assert.equal(meta.currentStage, 'assets');
    assert.equal(meta.completedAt, undefined);
  });
});

describe('vf CLI negative cases', { concurrency: 1 }, () => {
  let homeDir: string;

  before(async () => {
    homeDir = makeTempDir('vf-t4-neg-');
    writeMockConfig(homeDir);
    const init = await vf(homeDir, [
      'init',
      'demo',
      '--workflow',
      'animated-explainer',
    ]);
    assert.equal(init.exitCode, 0, init.stderr);
  });

  after(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('lists missing output patterns when vf next runs with no artifacts', async () => {
    const result = await vf(homeDir, ['next', 'demo']);
    assert.equal(result.exitCode, EXIT_CODE.MISSING_OUTPUTS);
    assert.match(result.stderr, /missing outputs/);
    assert.match(result.stderr, /metadata\/research\.json/);
    assert.match(result.stderr, /metadata\/proposal\.json/);
  });

  it('rejects checkout on a dirty workspace without --force', async () => {
    const snaps = await vf(homeDir, ['snaps', 'demo']);
    const head = /^(snap-\d{8}-\d{6}-[0-9a-f]{4})  .*\[HEAD\]$/m.exec(snaps.stdout);
    assert.ok(head?.[1]);
    writeRel(projectDir(homeDir, 'demo'), 'brief.txt', 'dirty brief');
    const result = await vf(homeDir, ['checkout', 'demo', head[1], '--exact']);
    assert.equal(result.exitCode, EXIT_CODE.DIRTY_WORKSPACE);
    assert.match(result.stderr, /unsaved changes/);
  });

  it('rejects an unknown --agent', async () => {
    const result = await vf(homeDir, [
      'run',
      'demo',
      'nope',
      '--agent',
      'does-not-exist',
    ]);
    assert.equal(result.exitCode, EXIT_CODE.UNKNOWN_AGENT);
    assert.match(result.stderr, /Unknown agent "does-not-exist"/);
  });
});

describe('compiled vf binary Stage 1 commands', () => {
  it('runs vf workflows through node dist/cli.js', () => {
    assert.ok(fs.existsSync(DIST_CLI), 'dist/cli.js must exist; npm test builds first');
    const homeDir = makeTempDir('vf-t4-bin-');
    try {
      const result = spawnSync(process.execPath, [DIST_CLI, 'workflows'], {
        env: {
          ...process.env,
          VIDEOFLOW_HOME: homeDir,
        },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /animated-explainer/);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
