import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.js';
import { UnknownAgentError } from '../src/errors.js';
import type { VideoFlowEngine } from '../src/engine.js';
import { runTui, TuiSession } from '../src/tui/app.js';
import { overlayRowWindow, renderFrame } from '../src/tui/renderer.js';
import {
  HELP_TEXT,
  MAX_LOG_LINES,
  appendLog,
  applyExactAlign,
  clampLogScroll,
  consumeTuiBuffer,
  createCheckoutPicker,
  createTuiState,
  headerFromProjectState,
  moveCheckoutCursor,
  openCheckout,
  parseSlashCommand,
  reduceTuiKey,
  scrollLogs,
  targetAssetsFromCheckout,
  toggleCheckoutRow,
  visibleLogSlice,
  type TuiHeader,
  type TuiState,
} from '../src/tui/state.js';
import type {
  AdvanceStageResult,
  AssetDiffEntry,
  CasDigest,
  CheckoutPlan,
  CheckoutResult,
  ProjectStateView,
  RunStageResult,
  Snapshot,
  WorkflowStage,
} from '../src/types.js';

function findRepoDir(startDir: string): string {
  let current = startDir;
  while (true) {
    if (
      fs.existsSync(path.join(current, 'package.json')) &&
      fs.existsSync(path.join(current, 'workflows'))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error('Cannot find VideoFlow repository root');
    }
    current = parent;
  }
}

const REPO_DIR = findRepoDir(path.dirname(fileURLToPath(import.meta.url)));

function digest(hexChar: string): CasDigest {
  return `sha256:${hexChar.repeat(64)}`;
}

function stage(
  id: string,
  gate: 'auto' | 'human' = 'auto',
): WorkflowStage {
  return {
    id,
    contract: { outputs: [`${id}.txt`], gate, snapshot: true, tools: [] },
    instructions: '',
    constraints: '',
  };
}

function sampleSnapshot(id: string, assets: Record<string, CasDigest> = {}): Snapshot {
  return {
    id,
    parent: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    label: id,
    workflowId: 'animated-explainer',
    workflowCommit: 'a'.repeat(40),
    currentStage: 'script',
    stateFiles: {},
    assets,
  };
}

function sampleView(overrides: Partial<ProjectStateView> = {}): ProjectStateView {
  const research = stage('research', 'auto');
  const script = stage('script', 'human');
  const assets = stage('assets', 'human');
  const render = stage('render', 'human');
  const head = sampleSnapshot('snap-v1', { 'assets/voice.wav': digest('c') });
  const base: ProjectStateView = {
    metadata: {
      id: 'demo',
      workflowId: 'animated-explainer',
      workflowCommit: 'a'.repeat(40),
      headSnapshotId: 'snap-v1',
      currentStage: 'script',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    workflow: {
      id: 'animated-explainer',
      name: 'Animated Explainer',
      description: 'demo workflow',
      defaults: { snapshot: true },
      overview: '',
      stages: [research, script, assets, render],
    },
    currentStage: script,
    head,
    outputs: { satisfied: true, checks: [] },
    dirty: false,
  };
  return { ...base, ...overrides };
}

function sampleHeader(view = sampleView()): TuiHeader {
  return headerFromProjectState(view, 'claude');
}

function blankState(overrides: Partial<TuiState> = {}): TuiState {
  return {
    ...createTuiState({
      header: sampleHeader(),
      knownAgents: ['claude', 'codex', 'mock'],
    }),
    ...overrides,
  };
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function logsText(state: TuiState): string {
  return state.logs.join('\n');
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

const idleRun: RunStageResult = {
  exitCode: 0,
  aborted: false,
  durationMs: 1,
  outputs: { satisfied: true, checks: [] },
  autoAdvanced: false,
  snapshot: null,
  currentStage: 'script',
  status: 'active',
};

function createMockEngine(options?: {
  view?: ProjectStateView;
  diffs?: AssetDiffEntry[];
  target?: Snapshot;
  dirty?: boolean;
  runStage?: VideoFlowEngine['runStage'];
  applyCheckout?: VideoFlowEngine['applyCheckout'];
}): { engine: VideoFlowEngine; applyCalls: Array<Record<string, CasDigest>> } {
  let view = options?.view ?? sampleView();
  const target = options?.target ?? sampleSnapshot('snap-v1', {
    'assets/voice.wav': digest('c'),
    'assets/old.wav': digest('d'),
  });
  const diffs = options?.diffs ?? [
    {
      path: 'assets/extra.wav',
      status: 'only_current',
      currentDigest: digest('a'),
    },
    {
      path: 'assets/voice.wav',
      status: 'modified',
      currentDigest: digest('b'),
      targetDigest: digest('c'),
    },
    {
      path: 'assets/old.wav',
      status: 'only_target',
      targetDigest: digest('d'),
    },
  ];
  const applyCalls: Array<Record<string, CasDigest>> = [];

  const engine: VideoFlowEngine = {
    listWorkflows: () => [],
    listProjects: () => [],
    getProjectState: async () => view,
    initProject: async () => view.metadata,
    createSnapshot: async (_id, label) => sampleSnapshot(`snap-${label}`, {}),
    listSnapshots: () => [target, sampleSnapshot('snap-v2', {})],
    planCheckout: async () =>
      ({
        dirty: options?.dirty ?? false,
        target,
        diffs,
      }) satisfies CheckoutPlan,
    applyCheckout:
      options?.applyCheckout ??
      (async (_id, _snapId, targetAssets) => {
        applyCalls.push({ ...targetAssets });
        const derivedId = 'snap-new';
        view = {
          ...view,
          metadata: { ...view.metadata, headSnapshotId: derivedId },
          dirty: false,
        };
        return {
          headSnapshotId: derivedId,
          snapshot: { ...target, id: derivedId, parent: target.id },
          derived: true,
        } satisfies CheckoutResult;
      }),
    runStage: options?.runStage ?? (async () => idleRun),
    previewIncremental: async () => ({
      digest: digest('p'),
      baseSnapshotId: target.id,
      indexStatus: 'valid',
      steps: [],
      warnings: [],
      budget: {
        currency: 'CNY',
        limit: null,
        spent: 0,
        reserved: 0,
        available: null,
        estimate: 0,
        allowed: true,
        code: null,
        items: [],
      },
    }),
    getBudgetPolicy: () => ({
      version: 1 as const,
      currency: 'CNY',
      limit: null,
      updatedAt: new Date(0).toISOString(),
    }),
    setBudgetPolicy: (_projectId: string, opts: { limit: number | null; currency?: string }) => ({
      version: 1 as const,
      currency: opts.currency ?? 'CNY',
      limit: opts.limit,
      updatedAt: new Date(0).toISOString(),
    }),
    getProjectCosts: () => ({
      policy: {
        version: 1 as const,
        currency: 'CNY',
        limit: null,
        updatedAt: new Date(0).toISOString(),
      },
      totalsByCurrency: {},
      attempts: [],
    }),
    reconcileCostAttempt: () => {
      throw new Error('not implemented in mock');
    },
    executeIncremental: async () => ({
      digest: digest('p'),
      baseSnapshotId: target.id,
      snapshot: null,
      indexStatus: 'valid',
      steps: [],
      warnings: [],
      callCounts: {},
      outputHashes: {},
    }),
    advanceStage: async () =>
      ({
        outputs: { satisfied: true, checks: [] },
        snapshot: sampleSnapshot('snap-gate', {}),
        previousStage: 'script',
        currentStage: 'assets',
        status: 'active',
        completed: false,
      }) satisfies AdvanceStageResult,
    runGc: () => ({ dryRun: true, referencedCount: 0, orphans: [], deleted: [] }),
  };
  return { engine, applyCalls };
}

describe('tui slash commands and state machine', () => {
  it('parses slash commands, invalid input, empty input, and plain instructions', () => {
    assert.deepEqual(parseSlashCommand(''), { kind: 'empty' });
    assert.deepEqual(parseSlashCommand('   '), { kind: 'empty' });
    assert.deepEqual(parseSlashCommand('do research'), {
      kind: 'instruction',
      text: 'do research',
    });
    assert.deepEqual(parseSlashCommand('/snap v1 notes'), {
      kind: 'snap',
      label: 'v1 notes',
    });
    assert.equal(parseSlashCommand('/snap').kind, 'invalid');
    assert.deepEqual(parseSlashCommand('/snaps'), { kind: 'snaps' });
    assert.deepEqual(parseSlashCommand('/checkout snap-v1'), {
      kind: 'checkout',
      snapId: 'snap-v1',
    });
    assert.equal(parseSlashCommand('/checkout').kind, 'invalid');
    assert.deepEqual(parseSlashCommand('/next'), { kind: 'next' });
    assert.deepEqual(parseSlashCommand('/agent mock'), {
      kind: 'agent',
      name: 'mock',
    });
    assert.equal(parseSlashCommand('/agent').kind, 'invalid');
    assert.deepEqual(parseSlashCommand('/help'), { kind: 'help' });
    assert.deepEqual(parseSlashCommand('/quit'), { kind: 'quit' });
    const unknown = parseSlashCommand('/nope');
    assert.equal(unknown.kind, 'invalid');
  });

  it('types input and submits the buffer on enter', () => {
    let state = blankState();
    for (const ch of '/next') {
      const next = reduceTuiKey(state, { type: 'char', value: ch });
      state = next.state;
    }
    const submitted = reduceTuiKey(state, { type: 'enter' });
    assert.equal(submitted.action.type, 'submit');
    assert.equal(submitted.action.type === 'submit' ? submitted.action.text : '', '/next');
    assert.equal(submitted.state.input, '');
  });

  it('clamps the log ring buffer and scrollback', () => {
    let state = blankState({ logs: [''] });
    for (let i = 0; i < 12; i += 1) {
      state = appendLog(state, `line-${i}\n`, 5);
    }
    assert.equal(state.logs.length, 5);
    assert.ok(state.logs[0]?.startsWith('line-8') || state.logs.join(' ').includes('line-11'));

    state = blankState({ logs: Array.from({ length: 20 }, (_, i) => `L${i}`) });
    state = scrollLogs(state, 100, 4);
    assert.equal(state.logScroll, maxScroll(20, 4));
    state = scrollLogs(state, -1000, 4);
    assert.equal(state.logScroll, 0);

    const latest = visibleLogSlice(blankState({
      logs: Array.from({ length: 10 }, (_, i) => `L${i}`),
      logScroll: 0,
    }), 3);
    assert.deepEqual(latest, ['L7', 'L8', 'L9']);

    const scrolled = visibleLogSlice(blankState({
      logs: Array.from({ length: 10 }, (_, i) => `L${i}`),
      logScroll: 3,
    }), 3);
    assert.deepEqual(scrolled, ['L4', 'L5', 'L6']);

    const clamped = clampLogScroll(
      blankState({ logs: ['a', 'b'], logScroll: 99 }),
      2,
    );
    assert.equal(clamped.logScroll, 0);
    assert.ok(MAX_LOG_LINES >= 5);
  });

  it('collapses carriage returns in agent progress output', () => {
    let state = blankState({ logs: [''] });
    state = appendLog(state, '10%\r100%\r\n');
    assert.equal(state.logs[0], '100%');
    assert.equal(state.logs[1], '');

    state = blankState({ logs: [''] });
    state = appendLog(state, '10%\r');
    state = appendLog(state, '100%\n');
    assert.equal(state.logs[0], '100%');
    assert.ok(!logsText(state).includes('10%100%'));
  });

  it('maps PgUp/PgDn and Ctrl+C in the key reducer', () => {
    const idle = reduceTuiKey(blankState(), { type: 'ctrl-c' });
    assert.equal(idle.action.type, 'quit');
    const aborting = reduceTuiKey(blankState({ running: true }), { type: 'ctrl-c' });
    assert.equal(aborting.action.type, 'abort');

    let state = blankState({
      logs: Array.from({ length: 30 }, (_, i) => `L${i}`),
    });
    const up = reduceTuiKey(state, { type: 'pgup' }, 5);
    assert.ok(up.state.logScroll > 0);
    state = up.state;
    const down = reduceTuiKey(state, { type: 'pgdn' }, 5);
    assert.ok(down.state.logScroll < state.logScroll);
  });

  it('parses raw TTY bytes into keys including PgUp and Ctrl+C', () => {
    const keys = consumeTuiBuffer(
      '/ok\r\u0003\u001b[5~\u001b[6~\u001b[A \u007f',
    ).keys;
    assert.deepEqual(
      keys.map((key) => key.type),
      ['char', 'char', 'char', 'enter', 'ctrl-c', 'pgup', 'pgdn', 'up', 'space', 'backspace'],
    );
    const flushed = consumeTuiBuffer('\u001b', { flushEsc: true });
    assert.deepEqual(flushed.keys, [{ type: 'esc' }]);
    assert.equal(flushed.pendingEsc, false);
  });
});

function maxScroll(count: number, rows: number): number {
  return Math.max(0, count - Math.max(1, rows));
}

describe('tui checkout overlay', () => {
  const diffs: AssetDiffEntry[] = [
    {
      path: 'assets/extra.wav',
      status: 'only_current',
      currentDigest: digest('a'),
    },
    {
      path: 'assets/voice.wav',
      status: 'modified',
      currentDigest: digest('b'),
      targetDigest: digest('c'),
    },
    {
      path: 'assets/old.wav',
      status: 'only_target',
      targetDigest: digest('d'),
    },
  ];
  const plan: CheckoutPlan = {
    dirty: false,
    target: sampleSnapshot('snap-v1', {
      'assets/voice.wav': digest('c'),
      'assets/old.wav': digest('d'),
    }),
    diffs,
  };

  it('navigates rows, toggles retention/version, and exact-aligns', () => {
    let picker = createCheckoutPicker(diffs);
    assert.equal(picker.rows.length, 3);
    assert.equal(picker.exactAlign, true);
    assert.equal(picker.rows[0]?.keepCurrent, false);

    picker = toggleCheckoutRow(picker);
    assert.equal(picker.rows[0]?.keepCurrent, true);
    assert.equal(picker.exactAlign, false);

    picker = moveCheckoutCursor(picker, 1);
    assert.equal(picker.cursor, 1);
    picker = toggleCheckoutRow(picker);
    assert.equal(picker.rows[1]?.keepCurrent, true);
    assert.equal(picker.rows[1]?.status, 'modified');

    picker = applyExactAlign(picker);
    assert.equal(picker.exactAlign, true);
    assert.ok(picker.rows.every((row) => !row.keepCurrent));
  });

  it('builds expected targetAssets and applyCheckout refreshes HEAD', async () => {
    const { engine, applyCalls } = createMockEngine({ diffs, target: plan.target });
    const session = await TuiSession.create(engine, 'demo', {
      agents: ['claude', 'mock'],
      defaultAgent: 'claude',
    });

    await session.submit('/checkout snap-v1');
    assert.equal(session.state.mode, 'checkout');
    assert.ok(session.state.checkout);

    await session.handleKey({ type: 'space' });
    await session.handleKey({ type: 'down' });
    await session.handleKey({ type: 'space' });

    const expected = targetAssetsFromCheckout(session.state.checkout);
    assert.equal(expected['assets/extra.wav'], digest('a'));
    assert.equal(expected['assets/voice.wav'], digest('b'));
    assert.equal(expected['assets/old.wav'], digest('d'));

    await session.handleKey({ type: 'enter' });
    assert.equal(session.state.mode, 'normal');
    assert.equal(applyCalls.length, 1);
    assert.deepEqual(applyCalls[0], expected);
    assert.equal(session.state.header.headSnapshotId, 'snap-new');
  });

  it('pressing a restores exact align before confirm', async () => {
    const { engine, applyCalls } = createMockEngine({ diffs, target: plan.target });
    const session = await TuiSession.create(engine, 'demo', {
      agents: ['claude'],
      defaultAgent: 'claude',
    });
    await session.submit('/checkout snap-v1');
    await session.handleKey({ type: 'space' });
    await session.handleKey({ type: 'char', value: 'a' });
    await session.handleKey({ type: 'enter' });
    assert.deepEqual(applyCalls[0], { ...plan.target.assets });
  });
});

describe('tui VideoFlowEngine integration', () => {
  it('appends streaming log chunks from runStage', async () => {
    const { engine } = createMockEngine({
      runStage: async (_id, _instruction, opts) => {
        opts?.onChunk?.({ stream: 'stdout', text: 'hello from stdout\n' });
        opts?.onChunk?.({ stream: 'stderr', text: 'warn from stderr\n' });
        return idleRun;
      },
    });
    const session = await TuiSession.create(engine, 'demo', {
      agents: ['claude', 'mock'],
      defaultAgent: 'claude',
    });
    await session.submit('do research');
    const text = logsText(session.state);
    assert.match(text, /hello from stdout/);
    assert.match(text, /warn from stderr/);
    assert.equal(session.state.running, false);
  });

  it('Ctrl+C during a run aborts via AbortSignal', async () => {
    let seenSignal: AbortSignal | undefined;
    const { engine } = createMockEngine({
      runStage: async (_id, _instruction, opts) => {
        seenSignal = opts?.signal;
        await new Promise<void>((resolve) => {
          const signal = opts?.signal;
          if (!signal) {
            resolve();
            return;
          }
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          ...idleRun,
          aborted: true,
          exitCode: null,
        };
      },
    });
    const session = await TuiSession.create(engine, 'demo', {
      agents: ['claude'],
      defaultAgent: 'claude',
    });
    const running = session.submit('slow job');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(session.state.running, true);
    const result = await session.handleKey({ type: 'ctrl-c' });
    assert.equal(result, 'continue');
    await running;
    assert.equal(seenSignal?.aborted, true);
    assert.equal(session.lastAbortSignal(), null);
    assert.equal(session.state.running, false);
    assert.match(logsText(session.state), /aborted/i);
  });

  it('rejects unknown /agent names against the configured list', async () => {
    const { engine } = createMockEngine();
    const session = await TuiSession.create(engine, 'demo', {
      agents: ['claude', 'mock'],
      defaultAgent: 'claude',
    });
    await session.submit('/agent nope');
    const expected = new UnknownAgentError('nope', ['claude', 'mock']);
    assert.match(logsText(session.state), /Unknown agent "nope"/);
    assert.match(logsText(session.state), /claude, mock/);
    assert.equal(session.state.header.agent, 'claude');
    assert.equal(expected.agent, 'nope');

    await session.submit('/agent mock');
    assert.equal(session.state.header.agent, 'mock');
    assert.match(logsText(session.state), /Agent set to mock/);
  });
});

describe('tui renderer', () => {
  it('renders header, log pane, input bar, and overlay without throwing', () => {
    let state = blankState({
      logs: ['first log line', 'second log line'],
      input: 'hello',
      statusLine: 'ready',
    });
    const wide = stripAnsi(renderFrame(state, 80, 24));
    assert.match(wide, /demo/);
    assert.match(wide, /Animated Explainer/);
    assert.match(wide, /HEAD snap-v1/);
    assert.match(wide, /agent=claude/);
    assert.match(wide, /\[done research\]/);
    assert.match(wide, /\[active script\/human\]/);
    assert.match(wide, /\[pending assets\/human\]/);
    assert.match(wide, /> hello/);
    assert.match(wide, /first log line/);

    const diffs: AssetDiffEntry[] = [
      {
        path: 'assets/extra.wav',
        status: 'only_current',
        currentDigest: digest('a'),
      },
    ];
    state = openCheckout(state, {
      dirty: true,
      target: sampleSnapshot('snap-v1', {}),
      diffs,
    }, 'snap-v1');
    const overlay = stripAnsi(renderFrame(state, 80, 24));
    assert.match(overlay, /Checkout snap-v1/);
    assert.match(overlay, /DIRTY WORKSPACE/);
    assert.match(overlay, /assets\/extra\.wav/);
    assert.match(overlay, /only_current/);

    assert.doesNotThrow(() => renderFrame(state, 10, 3));
    assert.doesNotThrow(() => renderFrame(state, 1, 1));
    const narrow = stripAnsi(renderFrame(state, 12, 5));
    assert.ok(narrow.length > 0);
  });

  it('keeps the checkout cursor and Mode line in view when rows overflow', () => {
    const diffs: AssetDiffEntry[] = Array.from({ length: 20 }, (_, i) => ({
      path: `assets/f${i}.wav`,
      status: 'modified',
      currentDigest: digest('b'),
      targetDigest: digest('c'),
    }));
    let state = openCheckout(
      blankState(),
      {
        dirty: false,
        target: sampleSnapshot('snap-v1', {}),
        diffs,
      },
      'snap-v1',
    );
    const overlay = state.checkout;
    assert.ok(overlay);
    state = {
      ...state,
      checkout: {
        ...overlay,
        picker: { ...overlay.picker, cursor: 15 },
      },
    };
    const window = overlayRowWindow(20, 15, 4);
    assert.ok(window.start <= 15 && 15 < window.end);

    const frame = stripAnsi(renderFrame(state, 60, 12));
    assert.match(frame, /Checkout snap-v1/);
    assert.match(frame, /f15/);
    assert.match(frame, /Mode: exact align/);
    assert.doesNotMatch(frame, /f0\.wav/);
  });
});

describe('vf tui CLI', () => {
  it('rejects non-TTY input with a clear error and no stack', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-tui-home-'));
    try {
      const result = await runCli(['tui', 'demo'], {
        homeDir,
        repoDir: REPO_DIR,
        isTTY: false,
      });
      assert.equal(result.exitCode, 4);
      assert.match(result.stderr, /TTY/);
      assert.doesNotMatch(result.stderr, /\n {4}at /);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('lists vf tui in help text', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-tui-help-'));
    try {
      const result = await runCli(['--help'], {
        homeDir,
        repoDir: REPO_DIR,
        isTTY: false,
      });
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, /vf tui <project-id>/);
      assert.match(HELP_TEXT, /\/checkout/);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe('runTui key queue', () => {
  it('aborts a running stage on Ctrl+C without quitting', async () => {
    let seenSignal: AbortSignal | undefined;
    let runStarted = false;
    let runFinished = false;
    const { engine } = createMockEngine({
      runStage: async (_id, _instruction, opts) => {
        seenSignal = opts?.signal;
        runStarted = true;
        await new Promise<void>((resolve) => {
          const signal = opts?.signal;
          if (!signal || signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        runFinished = true;
        return {
          ...idleRun,
          aborted: true,
          exitCode: null,
        };
      },
    });

    const stdin = makeFakeTtyStdin();
    const stdout = new PassThrough();
    stdout.resume();

    const finished = runTui(
      engine,
      'demo',
      {
        stdin,
        stdout,
        isTTY: true,
        columns: 80,
        rows: 24,
      },
      { agents: ['claude'], defaultAgent: 'claude' },
    );
    let settled = false;
    void finished.then(() => {
      settled = true;
    });

    await delay(30);
    stdin.write('hello world\r');
    await waitUntil(() => runStarted, 1000, 'runStage did not start');
    assert.equal(seenSignal?.aborted, false);

    stdin.write('\u0003');
    await waitUntil(() => seenSignal?.aborted === true, 1000, 'AbortSignal did not fire');
    await waitUntil(() => runFinished, 1000, 'runStage did not finish after abort');
    await delay(30);
    assert.equal(settled, false);

    stdin.write('\u0003');
    const code = await finished;
    assert.equal(code, 0);
    assert.equal(settled, true);
  });
});
