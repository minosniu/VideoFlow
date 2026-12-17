import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  applyExactAlign,
  applyPickerKey,
  consumePickerBuffer,
  createPickerState,
  ESC_FLUSH_MS,
  movePickerCursor,
  parseArgs,
  runCli,
  targetAssetsFromPicker,
  targetAssetsFromPlan,
  togglePickerRow,
  type CliResult,
} from '../src/cli.js';
import {
  canonicalReclaimGuardPath,
  canonicalRunLockPath,
  createEngine,
  parseLockPayload,
  pidAlive,
  STALE_PENDING_MS,
} from '../src/engine.js';
import { ConcurrentRunError, EXIT_CODE } from '../src/errors.js';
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
const RUN_ONCE = path.join(REPO_DIR, 'test', 'fixtures', 'run-once.mjs');
const PAUSE_UNLINK = path.join(REPO_DIR, 'test', 'fixtures', 'pause-unlink.mjs');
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

function writeMockConfig(
  homeDir: string,
  extra: { sleepMs?: number; startMarker?: string } = {},
): void {
  const args = [
    MOCK_AGENT,
    '--chunk-delay-ms',
    '0',
    '--write-outputs-from-prompt',
    '--dump-prompt',
    '.vf/last-prompt.txt',
    '--prompt',
    '{{prompt}}',
  ];
  if (extra.sleepMs !== undefined) {
    args.push('--sleep-ms', String(extra.sleepMs));
  }
  if (extra.startMarker) {
    args.push('--start-marker', extra.startMarker);
  }
  writeRel(
    homeDir,
    'config.json',
    `${JSON.stringify(
      {
        defaultAgent: 'mock',
        agents: {
          mock: {
            cmd: process.execPath,
            args,
          },
        },
      },
      null,
      2,
    )}\n`,
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitUntil(
  predicate: () => boolean,
  ms: number,
  message: string,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) {
      throw new Error(message);
    }
    await delay(10);
  }
}

function makeFakeTtyStdin(): NodeJS.ReadStream {
  const stream = new PassThrough();
  const tty = stream as PassThrough & {
    isTTY: boolean;
    isRaw: boolean;
    setRawMode: (mode: boolean) => NodeJS.ReadStream;
  };
  tty.isTTY = true;
  tty.isRaw = false;
  tty.setRawMode = function setRawMode(mode: boolean) {
    this.isRaw = mode;
    return this as unknown as NodeJS.ReadStream;
  };
  return tty as unknown as NodeJS.ReadStream;
}

function spawnRunOnce(
  args: string[],
  options: { importModule?: string; env?: NodeJS.ProcessEnv } = {},
): ChildProcess {
  const nodeArgs = options.importModule
    ? ['--import', pathToFileURL(options.importModule).href]
    : [];
  return spawn(process.execPath, [...nodeArgs, RUN_ONCE, ...args], {
    env: { ...process.env, ...options.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function waitChild(
  child: ChildProcess,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

function writeStaleLock(projectRoot: string, pid: number, token = 'stale-token'): string {
  const lockPath = canonicalRunLockPath(projectRoot);
  fs.writeFileSync(lockPath, `${JSON.stringify({ pid, token })}\n`);
  return lockPath;
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.ok(child.pid, 'expected a pid from spawnSync');
  return child.pid;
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

  it('maps Esc/q to cancel, Enter to confirm, and ignores Left/Right arrows', () => {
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
    const state = createPickerState(diffs);
    assert.equal(applyPickerKey(state, '\u001b').action, 'cancel');
    assert.equal(applyPickerKey(state, 'q').action, 'cancel');
    assert.equal(applyPickerKey(state, 'Q').action, 'cancel');
    assert.equal(applyPickerKey(state, '\r').action, 'confirm');
    assert.equal(applyPickerKey(state, '\u001b[C').action, 'continue');
    assert.equal(applyPickerKey(state, '\u001b[D').action, 'continue');
    const down = applyPickerKey(state, '\u001b[B');
    assert.equal(down.action, 'continue');
    assert.equal(down.state.cursor, 1);
    const toggled = applyPickerKey(state, ' ');
    assert.equal(toggled.state.rows[0]?.keepCurrent, true);
    const aligned = applyPickerKey(toggled.state, 'a');
    assert.equal(aligned.state.exactAlign, true);
    assert.equal(aligned.state.rows[0]?.keepCurrent, false);
  });

  it('distinguishes standalone Esc from CSI sequences in the picker buffer', () => {
    assert.deepEqual(consumePickerBuffer('\u001b'), {
      rest: '\u001b',
      keys: [],
      pendingEsc: true,
    });
    assert.deepEqual(consumePickerBuffer('\u001b', { flushEsc: true }), {
      rest: '',
      keys: ['\u001b'],
      pendingEsc: false,
    });
    assert.deepEqual(consumePickerBuffer('q'), {
      rest: '',
      keys: ['q'],
      pendingEsc: false,
    });
    assert.deepEqual(consumePickerBuffer('\u001b[A'), {
      rest: '',
      keys: ['\u001b[A'],
      pendingEsc: false,
    });
    assert.deepEqual(consumePickerBuffer('\u001b[B'), {
      rest: '',
      keys: ['\u001b[B'],
      pendingEsc: false,
    });
    assert.deepEqual(consumePickerBuffer('\u001b[C'), {
      rest: '',
      keys: [],
      pendingEsc: false,
    });
    assert.deepEqual(consumePickerBuffer('\u001b[D'), {
      rest: '',
      keys: [],
      pendingEsc: false,
    });
    assert.deepEqual(consumePickerBuffer('\u001b['), {
      rest: '\u001b[',
      keys: [],
      pendingEsc: true,
    });
    assert.deepEqual(consumePickerBuffer(' a\r'), {
      rest: '',
      keys: [' ', 'a', '\r'],
      pendingEsc: false,
    });
    assert.deepEqual(consumePickerBuffer('\u001bOA'), {
      rest: '',
      keys: ['\u001b[A'],
      pendingEsc: false,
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
    assert.match(readRel(demo, 'brief.txt'), /content-addressed storage/i);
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

describe('run lock payload and pidAlive', () => {
  it('rejects empty files and pid 0 instead of treating them as a live owner', () => {
    assert.equal(parseLockPayload(''), null);
    assert.equal(parseLockPayload('   \n'), null);
    assert.equal(parseLockPayload('0'), null);
    assert.equal(parseLockPayload('{"pid":0,"token":"x"}'), null);
    assert.equal(parseLockPayload('{"pid":12,"token":""}'), null);
    assert.deepEqual(parseLockPayload('{"pid":12,"token":"abc"}'), {
      pid: 12,
      token: 'abc',
    });
    assert.deepEqual(parseLockPayload('4242\n'), { pid: 4242, token: '' });
  });

  it('treats the current process as alive and ESRCH pids as dead', () => {
    assert.equal(pidAlive(process.pid), true);
    assert.equal(pidAlive(0), false);
    assert.equal(pidAlive(-1), false);
    assert.equal(pidAlive(deadPid()), false);
    assert.equal(pidAlive(1), true);
  });
});

describe('per-project run lock', { concurrency: 1 }, () => {
  let homeDir: string;
  let demo: string;

  before(async () => {
    homeDir = makeTempDir('vf-t4-lock-');
    demo = projectDir(homeDir, 'lockdemo');
    writeMockConfig(homeDir);
    const init = await vf(homeDir, [
      'init',
      'lockdemo',
      '--workflow',
      'animated-explainer',
    ]);
    assert.equal(init.exitCode, 0, init.stderr);
  });

  after(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('rejects a second run on the same engine instance while the first Agent is live', async () => {
    writeMockConfig(homeDir, { sleepMs: 600 });
    const engine = createEngine({ homeDir, repoDir: REPO_DIR });
    let ready = false;
    const first = engine.runStage('lockdemo', 'hold', {
      onChunk: (chunk) => {
        if (chunk.text.includes('READY')) {
          ready = true;
        }
      },
    });
    await waitUntil(() => ready, 3_000, 'first agent never printed READY');
    await assert.rejects(
      () => engine.runStage('lockdemo', 'second'),
      (err: unknown) => err instanceof ConcurrentRunError,
    );
    const result = await first;
    assert.equal(result.exitCode, 0);
  });

  it('rejects a second VideoFlowEngine instance in the same process', async () => {
    writeMockConfig(homeDir, { sleepMs: 600 });
    const firstEngine = createEngine({ homeDir, repoDir: REPO_DIR });
    const secondEngine = createEngine({ homeDir, repoDir: REPO_DIR });
    let ready = false;
    const first = firstEngine.runStage('lockdemo', 'hold', {
      onChunk: (chunk) => {
        if (chunk.text.includes('READY')) {
          ready = true;
        }
      },
    });
    await waitUntil(() => ready, 3_000, 'first instance never printed READY');
    await assert.rejects(
      () => secondEngine.runStage('lockdemo', 'second'),
      (err: unknown) => err instanceof ConcurrentRunError,
    );
    const result = await first;
    assert.equal(result.exitCode, 0);
  });

  it('rejects a second runCli() in the same process', async () => {
    const marker = path.join(demo, '.vf', 'agent-starts.log');
    fs.rmSync(marker, { force: true });
    writeMockConfig(homeDir, { sleepMs: 700, startMarker: '.vf/agent-starts.log' });
    const first = vf(homeDir, ['run', 'lockdemo', 'hold']);
    await waitUntil(
      () => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim().length > 0,
      3_000,
      'runCli agent never wrote start marker',
    );
    const second = await vf(homeDir, ['run', 'lockdemo', 'second']);
    assert.equal(second.exitCode, EXIT_CODE.CONCURRENT_RUN, second.stderr);
    assert.match(second.stderr, /already has a running Agent CLI process/);
    const firstResult = await first;
    assert.equal(firstResult.exitCode, 0, firstResult.stderr);
  });

  it('rejects a second OS process while the first Agent holds the lock', async () => {
    const marker = path.join(demo, '.vf', 'agent-starts.log');
    fs.rmSync(marker, { force: true });
    writeMockConfig(homeDir, { sleepMs: 800, startMarker: '.vf/agent-starts.log' });
    const first = spawnRunOnce([
      '--home',
      homeDir,
      '--repo',
      REPO_DIR,
      '--project',
      'lockdemo',
      '--instruction',
      'hold',
    ]);
    await waitUntil(
      () => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim().length > 0,
      3_000,
      'cross-process agent never wrote start marker',
    );
    const second = await waitChild(
      spawnRunOnce([
        '--home',
        homeDir,
        '--repo',
        REPO_DIR,
        '--project',
        'lockdemo',
        '--instruction',
        'second',
      ]),
    );
    assert.equal(second.status, EXIT_CODE.CONCURRENT_RUN, second.stderr);
    const firstResult = await waitChild(first);
    assert.equal(firstResult.status, 0, firstResult.stderr);
  });

  it('recovers a lock whose owner PID is dead', async () => {
    writeMockConfig(homeDir);
    writeStaleLock(demo, deadPid());
    const result = await vf(homeDir, ['run', 'lockdemo', 'after stale pid']);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(fs.existsSync(canonicalRunLockPath(demo)), false);
  });

  it('treats a recently empty lock file as held', async () => {
    const lockPath = canonicalRunLockPath(demo);
    fs.writeFileSync(lockPath, '');
    const result = await vf(homeDir, ['run', 'lockdemo', 'empty pending']);
    assert.equal(result.exitCode, EXIT_CODE.CONCURRENT_RUN, result.stderr);
    fs.rmSync(lockPath, { force: true });
  });

  it('reclaims an old empty lock file', async () => {
    const lockPath = canonicalRunLockPath(demo);
    fs.writeFileSync(lockPath, '');
    const aged = new Date(Date.now() - STALE_PENDING_MS - 5_000);
    fs.utimesSync(lockPath, aged, aged);
    const result = await vf(homeDir, ['run', 'lockdemo', 'old empty']);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(fs.existsSync(lockPath), false);
  });

  it('lets only one of two processes reclaim a stale lock and start an Agent', async () => {
    const marker = path.join(demo, '.vf', 'agent-starts.log');
    fs.rmSync(marker, { force: true });
    writeMockConfig(homeDir, { sleepMs: 500, startMarker: '.vf/agent-starts.log' });
    writeStaleLock(demo, deadPid());
    const waitFile = path.join(homeDir, 'go-reclaim');
    fs.rmSync(waitFile, { force: true });
    const args = [
      '--home',
      homeDir,
      '--repo',
      REPO_DIR,
      '--project',
      'lockdemo',
      '--instruction',
      'reclaim',
      '--wait-file',
      waitFile,
    ];
    const first = spawnRunOnce(args);
    const second = spawnRunOnce(args);
    await delay(400);
    fs.writeFileSync(waitFile, 'go\n');
    const results = await Promise.all([waitChild(first), waitChild(second)]);
    const statuses = results.map((item) => item.status).sort();
    assert.deepEqual(
      statuses,
      [0, EXIT_CODE.CONCURRENT_RUN],
      results.map((item) => `${item.status}: ${item.stderr}`).join(' | '),
    );
    const started = fs.existsSync(marker)
      ? fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean)
      : [];
    assert.equal(started.length, 1, `expected one agent start, got ${started.join(',')}`);
  });

  it('does not steal a live reclaim guard even when the guard file is old', async () => {
    writeMockConfig(homeDir);
    const lockPath = writeStaleLock(demo, deadPid());
    const guardPath = canonicalReclaimGuardPath(lockPath);
    fs.writeFileSync(
      guardPath,
      `${JSON.stringify({ pid: 1, token: 'live-guard' })}\n`,
    );
    const aged = new Date(Date.now() - 60_000);
    fs.utimesSync(guardPath, aged, aged);
    const result = await vf(homeDir, ['run', 'lockdemo', 'guard held']);
    assert.equal(result.exitCode, EXIT_CODE.CONCURRENT_RUN, result.stderr);
    assert.equal(fs.existsSync(guardPath), true);
    const guard = JSON.parse(fs.readFileSync(guardPath, 'utf8')) as {
      token: string;
    };
    assert.equal(guard.token, 'live-guard');
    fs.rmSync(guardPath, { force: true });
    fs.rmSync(lockPath, { force: true });
  });

  it('does not start an Agent when a dead or empty reclaim guard is left behind', async () => {
    const marker = path.join(demo, '.vf', 'agent-starts.log');
    writeMockConfig(homeDir, { startMarker: '.vf/agent-starts.log' });
    const lockPath = writeStaleLock(demo, deadPid());
    const guardPath = canonicalReclaimGuardPath(lockPath);

    fs.writeFileSync(
      guardPath,
      `${JSON.stringify({ pid: deadPid(), token: 'dead-guard' })}\n`,
    );
    fs.rmSync(marker, { force: true });
    const dead = await vf(homeDir, ['run', 'lockdemo', 'dead guard']);
    assert.equal(dead.exitCode, EXIT_CODE.CONCURRENT_RUN, dead.stderr);
    assert.match(dead.stderr, /stale or empty reclaim guard/i);
    assert.match(dead.stderr, /run\.lock\.reclaim/);
    assert.match(dead.stderr, /Confirm every VideoFlow Agent for this project has stopped/);
    assert.match(dead.stderr, /delete that file and retry/i);
    assert.equal(fs.existsSync(guardPath), true);
    assert.equal(fs.existsSync(marker), false);

    fs.writeFileSync(guardPath, '');
    const empty = await vf(homeDir, ['run', 'lockdemo', 'empty guard']);
    assert.equal(empty.exitCode, EXIT_CODE.CONCURRENT_RUN, empty.stderr);
    assert.match(empty.stderr, /stale or empty reclaim guard/i);
    assert.match(
      empty.stderr,
      new RegExp(guardPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
    assert.equal(fs.existsSync(marker), false);
    fs.rmSync(guardPath, { force: true });
    fs.rmSync(lockPath, { force: true });
  });

  it('after the leftover guard is removed, only one of two processes starts an Agent', async () => {
    const marker = path.join(demo, '.vf', 'agent-starts.log');
    fs.rmSync(marker, { force: true });
    writeMockConfig(homeDir, { sleepMs: 500, startMarker: '.vf/agent-starts.log' });
    const lockPath = writeStaleLock(demo, deadPid());
    const guardPath = canonicalReclaimGuardPath(lockPath);
    fs.writeFileSync(
      guardPath,
      `${JSON.stringify({ pid: deadPid(), token: 'leftover-guard' })}\n`,
    );
    const blocked = await vf(homeDir, ['run', 'lockdemo', 'still blocked']);
    assert.equal(blocked.exitCode, EXIT_CODE.CONCURRENT_RUN, blocked.stderr);
    assert.equal(fs.existsSync(marker), false);

    fs.rmSync(guardPath, { force: true });
    const waitFile = path.join(homeDir, 'go-after-guard-cleanup');
    fs.rmSync(waitFile, { force: true });
    const args = [
      '--home',
      homeDir,
      '--repo',
      REPO_DIR,
      '--project',
      'lockdemo',
      '--instruction',
      'after-cleanup',
      '--wait-file',
      waitFile,
    ];
    const first = spawnRunOnce(args);
    const second = spawnRunOnce(args);
    await delay(400);
    fs.writeFileSync(waitFile, 'go\n');
    const results = await Promise.all([waitChild(first), waitChild(second)]);
    const statuses = results.map((item) => item.status).sort();
    assert.deepEqual(
      statuses,
      [0, EXIT_CODE.CONCURRENT_RUN],
      results.map((item) => `${item.status}: ${item.stderr}`).join(' | '),
    );
    const started = fs.existsSync(marker)
      ? fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean)
      : [];
    assert.equal(started.length, 1, `expected one agent start, got ${started.join(',')}`);
    fs.rmSync(lockPath, { force: true });
  });

  async function runPausedReclaim(kind: 'stale-pid' | 'empty'): Promise<void> {
    const marker = path.join(demo, '.vf', 'agent-starts.log');
    fs.rmSync(marker, { force: true });
    writeMockConfig(homeDir, { sleepMs: 400, startMarker: '.vf/agent-starts.log' });
    const lockPath = canonicalRunLockPath(demo);
    if (kind === 'stale-pid') {
      writeStaleLock(demo, deadPid());
    } else {
      fs.writeFileSync(lockPath, '');
      const aged = new Date(Date.now() - STALE_PENDING_MS - 5_000);
      fs.utimesSync(lockPath, aged, aged);
    }
    const ready = path.join(homeDir, `pause-ready-${kind}`);
    const resume = path.join(homeDir, `pause-resume-${kind}`);
    fs.rmSync(ready, { force: true });
    fs.rmSync(resume, { force: true });
    const args = [
      '--home',
      homeDir,
      '--repo',
      REPO_DIR,
      '--project',
      'lockdemo',
      '--instruction',
      `paused-${kind}`,
    ];
    const paused = spawnRunOnce(args, {
      importModule: PAUSE_UNLINK,
      env: {
        VIDEOFLOW_TEST_PAUSE_READY: ready,
        VIDEOFLOW_TEST_PAUSE_RESUME: resume,
        VIDEOFLOW_TEST_PAUSE_TIMEOUT_MS: '15000',
      },
    });
    await waitUntil(() => fs.existsSync(ready), 5_000, `${kind}: A never paused before unlink`);
    const pausedLog = fs.readFileSync(ready, 'utf8');
    assert.match(pausedLog, /paused pid=/);
    const rival = spawnRunOnce(args);
    const rivalResult = await waitChild(rival);
    assert.equal(
      rivalResult.status,
      EXIT_CODE.CONCURRENT_RUN,
      `${kind} rival: ${rivalResult.stderr}`,
    );
    fs.writeFileSync(resume, 'go\n');
    const pausedResult = await waitChild(paused);
    assert.equal(
      pausedResult.status,
      0,
      `${kind} paused: ${pausedResult.stderr}\n${fs.readFileSync(ready, 'utf8')}`,
    );
    const started = fs.existsSync(marker)
      ? fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean)
      : [];
    assert.equal(
      started.length,
      1,
      `${kind}: expected one agent start, got ${started.join(',')}`,
    );
  }

  it('pause-before-unlink: only one Agent reclaiming a dead-PID lock', async () => {
    await runPausedReclaim('stale-pid');
  });

  it('pause-before-unlink: only one Agent reclaiming an old empty lock', async () => {
    await runPausedReclaim('empty');
  });
});

describe('TTY checkout picker', { concurrency: 1 }, () => {
  let homeDir: string;
  let demo: string;
  let v1: string;

  before(async () => {
    homeDir = makeTempDir('vf-t4-tty-');
    demo = projectDir(homeDir, 'demo');
    writeMockConfig(homeDir);
    const init = await vf(homeDir, [
      'init',
      'demo',
      '--workflow',
      'animated-explainer',
    ]);
    assert.equal(init.exitCode, 0, init.stderr);
    writeRel(demo, 'assets/generated/shot_01.png', 'shot-v1');
    const snap1 = await vf(homeDir, ['snap', 'demo', '-m', 'v1']);
    assert.equal(snap1.exitCode, 0, snap1.stderr);
    v1 = parseSnapshotId(snap1.stdout);
    writeRel(demo, 'assets/audio/extra.wav', 'audio-extra');
    writeRel(demo, 'assets/generated/shot_01.png', 'shot-v2');
    const snap2 = await vf(homeDir, ['snap', 'demo', '-m', 'v2']);
    assert.equal(snap2.exitCode, 0, snap2.stderr);
    assert.match(snap2.stdout, /Snapshot /);
  });

  after(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  async function runPicker(
    keys: Array<string | number>,
    args: string[] = ['checkout', 'demo', v1],
  ): Promise<{ result: CliResult; rendered: string }> {
    const stdin = makeFakeTtyStdin();
    const stdout = new PassThrough();
    let rendered = '';
    stdout.on('data', (chunk) => {
      rendered += String(chunk);
    });
    const pending = runCli(args, {
      homeDir,
      repoDir: REPO_DIR,
      stdin,
      stdout,
      isTTY: true,
    });
    await waitUntil(
      () => rendered.includes('Mode: exact align') || rendered.includes('Checkout cancelled'),
      3_000,
      'interactive picker never rendered',
    );
    for (const key of keys) {
      if (typeof key === 'number') {
        await delay(key);
        continue;
      }
      stdin.write(key);
    }
    const result = await pending;
    stdin.end();
    return { result, rendered };
  }

  it('cancels on Esc after the flush timeout instead of hanging', async () => {
    const started = Date.now();
    const { result } = await runPicker(['\u001b', ESC_FLUSH_MS + 80]);
    assert.equal(result.exitCode, 1, result.stderr);
    assert.match(result.stdout, /Checkout cancelled/);
    assert.ok(Date.now() - started < 1_500, 'Esc cancel hung');
  });

  it('cancels on q', async () => {
    const { result } = await runPicker(['q']);
    assert.equal(result.exitCode, 1, result.stderr);
    assert.match(result.stdout, /Checkout cancelled/);
  });

  it('ignores Left/Right arrows and still accepts a later cancel', async () => {
    const stdin = makeFakeTtyStdin();
    const stdout = new PassThrough();
    let rendered = '';
    stdout.on('data', (chunk) => {
      rendered += String(chunk);
    });
    const pending = runCli(['checkout', 'demo', v1], {
      homeDir,
      repoDir: REPO_DIR,
      stdin,
      stdout,
      isTTY: true,
    });
    await waitUntil(
      () => rendered.includes('Mode: exact align'),
      3_000,
      'picker never rendered for arrow test',
    );
    stdin.write('\u001b[C');
    const afterRight = await Promise.race([
      pending.then((result) => ({ done: true as const, result })),
      delay(120).then(() => ({ done: false as const })),
    ]);
    assert.equal(afterRight.done, false, 'Right arrow cancelled the picker');
    stdin.write('\u001b[D');
    const afterLeft = await Promise.race([
      pending.then((result) => ({ done: true as const, result })),
      delay(120).then(() => ({ done: false as const })),
    ]);
    assert.equal(afterLeft.done, false, 'Left arrow cancelled the picker');
    stdin.write('q');
    const result = await pending;
    assert.equal(result.exitCode, 1, result.stderr);
    assert.match(result.stdout, /Checkout cancelled/);
  });

  it('navigates with arrows, space, a, and Enter', async () => {
    const { result } = await runPicker(['\u001b[B', ' ', 'a', '\r']);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /HEAD points at the target snapshot/);
    assert.equal(readRel(demo, 'assets/generated/shot_01.png'), 'shot-v1');
    assert.equal(existsRel(demo, 'assets/audio/extra.wav'), false);
  });

  it('rejects a dirty TTY checkout before opening the picker', async () => {
    const back = await vf(homeDir, ['checkout', 'demo', v1, '--exact', '--force']);
    assert.equal(back.exitCode, 0, back.stderr);
    writeRel(demo, 'brief.txt', 'dirty brief');
    const stdin = makeFakeTtyStdin();
    const stdout = new PassThrough();
    let rendered = '';
    stdout.on('data', (chunk) => {
      rendered += String(chunk);
    });
    const result = await runCli(['checkout', 'demo', v1], {
      homeDir,
      repoDir: REPO_DIR,
      stdin,
      stdout,
      isTTY: true,
    });
    assert.equal(result.exitCode, EXIT_CODE.DIRTY_WORKSPACE, result.stderr);
    assert.match(result.stderr, /unsaved changes/);
    assert.equal(rendered.includes('Mode: exact align'), false);
    assert.equal(rendered.includes('Checkout'), false);
  });
});
