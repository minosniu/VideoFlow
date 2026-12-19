#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatMillionths,
  parseCurrencyAmountToMillionths,
} from './budget.js';
import { loadConfig, resolveStageTimeoutMs } from './config.js';
import { loadProjectMetadata } from './snapshot.js';
import { formatSafeFailureSummary } from './diagnostics.js';
import { createEngine, type VideoFlowEngineImpl } from './engine.js';
import { DirtyWorkspaceError, EXIT_CODE, VideoFlowError } from './errors.js';
import {
  createLocalExplainerExecutor,
  LocalExplainerFailure,
  type LocalExplainerDeps,
  type LocalExplainerResult,
} from './local-explainer.js';
import {
  assertHomeOutsideRepo,
  assertPosixRelativePath,
  defaultHomeDir,
  resolveThroughExistingAncestor,
} from './paths.js';
import { runTui } from './tui/app.js';
import {
  DEFAULT_GUI_HOST,
  DEFAULT_GUI_PORT,
  startGuiServer,
} from './gui/server.js';
import type {
  AssetDiffEntry,
  CasDigest,
  CheckoutPlan,
  Snapshot,
} from './types.js';

function readPackageVersion(): string {
  const candidates = [
    new URL('../package.json', import.meta.url),
    new URL('../../package.json', import.meta.url),
  ];
  for (const url of candidates) {
    try {
      const raw = fs.readFileSync(url, 'utf8');
      const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
      if (
        parsed.name === 'videoflow' &&
        typeof parsed.version === 'string' &&
        parsed.version.length > 0
      ) {
        return parsed.version;
      }
    } catch {
      // try next candidate
    }
  }
  throw new Error('Unable to resolve videoflow package.json version');
}

export const VERSION = readPackageVersion();

export interface CliRunOptions {
  homeDir?: string;
  repoDir?: string;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  isTTY?: boolean;
  pathEnv?: string;
  explainerDeps?: LocalExplainerDeps;
  heartbeatIntervalMs?: number;
}

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ParsedArgs {
  command: string | undefined;
  positional: string[];
  flags: {
    help: boolean;
    version: boolean;
    workflow?: string;
    agent?: string;
    message?: string;
    exact: boolean;
    force: boolean;
    apply: boolean;
    keep: string[];
    port?: string;
    host?: string;
    project?: string;
    set?: string;
    currency?: string;
    off: boolean;
    details: boolean;
    reconcile?: string;
    resolution?: string;
    amount?: string;
    reason?: string;
    all: boolean;
    yes: boolean;
    out?: string;
    approveBudget?: string;
    timeout?: string;
  };
}

export interface PickerRow {
  path: string;
  status: AssetDiffEntry['status'];
  currentDigest?: CasDigest;
  targetDigest?: CasDigest;
  keepCurrent: boolean;
}

export interface PickerState {
  rows: PickerRow[];
  cursor: number;
  exactAlign: boolean;
}

export function resolveRepoDir(cliFileUrl = import.meta.url): string {
  const cliPath = resolveThroughExistingAncestor(fileURLToPath(cliFileUrl));
  return path.resolve(path.dirname(cliPath), '..');
}

export function resolveHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  userHome: string = os.homedir(),
): string {
  const raw = env.VIDEOFLOW_HOME;
  if (raw === undefined || raw.trim() === '') {
    return defaultHomeDir(userHome);
  }
  return raw;
}

export function renderHelp(version = VERSION): string {
  return `vf ${version} — VideoFlow CLI

Usage:
  vf --help
  vf --version
  vf workflows
  vf openmontage check
  vf import-openmontage <pipeline-name> [--out <workflow-id>]
  vf create "<topic>" --workflow <wf-id> [--project <id>] [--agent <name>] [--yes] [--timeout <sec>]
  vf resume <project-id>
  vf init <project-id> --workflow <workflow-id>
  vf run <project-id> "<instruction>" [--agent <name>] [--all] [--yes] [--timeout <sec>]
  vf next <project-id> [--approve-budget <usd>]
  vf snap <project-id> -m "<label>"
  vf snaps <project-id>
  vf checkout <project-id> <snap-id> [--exact] [--force] [--keep <path>...]
  vf tui <project-id>
  vf gui [--port 3456] [--host 127.0.0.1] [--project <id>]
  vf gc [--apply]

Home: $VIDEOFLOW_HOME (default ~/.videoflow).
Home must stay outside the VideoFlow repository.
`;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: ParsedArgs['flags'] = {
    help: false,
    version: false,
    exact: false,
    force: false,
    apply: false,
    off: false,
    details: false,
    all: false,
    yes: false,
    keep: [],
  };
  const positional: string[] = [];
  let command: string | undefined;
  let i = 0;

  const takeValue = (flag: string): string => {
    i += 1;
    const value = argv[i];
    if (value === undefined || value.startsWith('-')) {
      throw new VideoFlowError(`Flag ${flag} needs a value.`, 4, 'VALIDATION');
    }
    return value;
  };

  while (i < argv.length) {
    const arg = argv[i];
    if (arg === undefined) {
      break;
    }
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg === '--version' || arg === '-v') {
      flags.version = true;
    } else if (arg === '--exact') {
      flags.exact = true;
    } else if (arg === '--force') {
      flags.force = true;
    } else if (arg === '--apply') {
      flags.apply = true;
    } else if (arg === '--off') {
      flags.off = true;
    } else if (arg === '--details') {
      flags.details = true;
    } else if (arg === '--all') {
      flags.all = true;
    } else if (arg === '--yes') {
      flags.yes = true;
    } else if (arg === '--out') {
      flags.out = takeValue(arg);
    } else if (arg === '--approve-budget') {
      flags.approveBudget = takeValue(arg);
    } else if (arg === '--timeout') {
      flags.timeout = takeValue(arg);
    } else if (arg === '--set') {
      flags.set = takeValue(arg);
    } else if (arg === '--currency') {
      flags.currency = takeValue(arg);
    } else if (arg === '--reconcile') {
      flags.reconcile = takeValue(arg);
    } else if (arg === '--resolution') {
      flags.resolution = takeValue(arg);
    } else if (arg === '--amount') {
      flags.amount = takeValue(arg);
    } else if (arg === '--reason') {
      flags.reason = takeValue(arg);
    } else if (arg === '-m' || arg === '--message') {
      flags.message = takeValue(arg);
    } else if (arg === '--workflow') {
      flags.workflow = takeValue(arg);
    } else if (arg === '--agent') {
      flags.agent = takeValue(arg);
    } else if (arg === '--port') {
      flags.port = takeValue(arg);
    } else if (arg === '--host') {
      flags.host = takeValue(arg);
    } else if (arg === '--project') {
      flags.project = takeValue(arg);
    } else if (arg === '--keep') {
      i += 1;
      let added = 0;
      while (i < argv.length) {
        const keepPath = argv[i];
        if (keepPath === undefined || keepPath.startsWith('-')) {
          break;
        }
        flags.keep.push(keepPath);
        added += 1;
        i += 1;
      }
      if (added === 0) {
        throw new VideoFlowError('Flag --keep needs at least one path.', 4, 'VALIDATION');
      }
      i -= 1;
    } else if (arg.startsWith('-')) {
      throw new VideoFlowError(`Unknown flag ${arg}.`, 4, 'VALIDATION');
    } else if (command === undefined) {
      command = arg;
    } else {
      positional.push(arg);
    }
    i += 1;
  }

  return { command, positional, flags };
}

export function pickerRowsFromDiffs(diffs: AssetDiffEntry[]): PickerRow[] {
  return diffs
    .filter((diff) => diff.status !== 'unchanged')
    .map((diff) => ({
      path: diff.path,
      status: diff.status,
      currentDigest: diff.currentDigest,
      targetDigest: diff.targetDigest,
      keepCurrent: false,
    }));
}

export function createPickerState(diffs: AssetDiffEntry[]): PickerState {
  return {
    rows: pickerRowsFromDiffs(diffs),
    cursor: 0,
    exactAlign: true,
  };
}

export function applyExactAlign(state: PickerState): PickerState {
  return {
    ...state,
    exactAlign: true,
    rows: state.rows.map((row) => ({ ...row, keepCurrent: false })),
  };
}

export function togglePickerRow(state: PickerState): PickerState {
  const row = state.rows[state.cursor];
  if (!row || (row.status !== 'only_current' && row.status !== 'modified')) {
    return state;
  }
  const rows = state.rows.map((item, index) =>
    index === state.cursor ? { ...item, keepCurrent: !item.keepCurrent } : item,
  );
  return {
    ...state,
    rows,
    exactAlign: rows.every((item) => !item.keepCurrent),
  };
}

export function movePickerCursor(state: PickerState, delta: number): PickerState {
  if (state.rows.length === 0) {
    return state;
  }
  const next = (state.cursor + delta + state.rows.length) % state.rows.length;
  return { ...state, cursor: next };
}

export function targetAssetsFromPlan(
  plan: CheckoutPlan,
  options: { exact?: boolean; keep?: string[] } = {},
): Record<string, CasDigest> {
  if (options.exact && options.keep && options.keep.length > 0) {
    throw new VideoFlowError(
      'Use either --exact or --keep, not both.',
      4,
      'VALIDATION',
    );
  }
  if (options.exact || !options.keep || options.keep.length === 0) {
    return { ...plan.target.assets };
  }

  const targetAssets: Record<string, CasDigest> = { ...plan.target.assets };
  const keepSet = new Set(options.keep.map((rel) => assertPosixRelativePath(rel)));
  const diffsByPath = new Map(plan.diffs.map((diff) => [diff.path, diff]));

  for (const rel of keepSet) {
    const diff = diffsByPath.get(rel);
    if (!diff) {
      throw new VideoFlowError(
        `Cannot keep "${rel}". Path is not in the checkout diff.`,
        4,
        'VALIDATION',
      );
    }
    if (diff.status === 'only_current' || diff.status === 'modified') {
      if (!diff.currentDigest) {
        throw new VideoFlowError(
          `Cannot keep "${rel}". Current digest is missing.`,
          4,
          'VALIDATION',
        );
      }
      targetAssets[rel] = diff.currentDigest;
      continue;
    }
    if (diff.status === 'unchanged' && diff.targetDigest) {
      targetAssets[rel] = diff.targetDigest;
      continue;
    }
    throw new VideoFlowError(
      `Cannot keep "${rel}". Status is ${diff.status}.`,
      4,
      'VALIDATION',
    );
  }
  return targetAssets;
}

export function targetAssetsFromPicker(
  plan: CheckoutPlan,
  state: PickerState,
): Record<string, CasDigest> {
  const targetAssets: Record<string, CasDigest> = { ...plan.target.assets };
  for (const row of state.rows) {
    if (row.status === 'only_current' && row.keepCurrent && row.currentDigest) {
      targetAssets[row.path] = row.currentDigest;
    }
    if (row.status === 'modified' && row.keepCurrent && row.currentDigest) {
      targetAssets[row.path] = row.currentDigest;
    }
  }
  return targetAssets;
}

export function renderPicker(state: PickerState, targetId: string): string {
  const lines = [
    `Checkout ${targetId}`,
    'Up/Down move. Space toggle keep/version. a exact align. Enter confirm. q/Esc cancel.',
    '',
  ];
  if (state.rows.length === 0) {
    lines.push('(no asset differences)');
  }
  for (let i = 0; i < state.rows.length; i += 1) {
    const row = state.rows[i];
    if (!row) {
      continue;
    }
    const marker = i === state.cursor ? '>' : ' ';
    let choice = 'target';
    if (row.status === 'only_current') {
      choice = row.keepCurrent ? 'keep' : 'drop';
    } else if (row.status === 'modified') {
      choice = row.keepCurrent ? 'current' : 'target';
    } else if (row.status === 'only_target') {
      choice = 'restore';
    }
    lines.push(`${marker} [${row.status}] ${row.path} (${choice})`);
  }
  lines.push('');
  lines.push(state.exactAlign ? 'Mode: exact align' : 'Mode: partial keep');
  return `${lines.join('\n')}\n`;
}

export const ESC_FLUSH_MS = 50;

export type PickerAction = 'confirm' | 'cancel' | 'continue';

export function applyPickerKey(
  state: PickerState,
  key: string,
): { state: PickerState; action: PickerAction } {
  if (key === '\u0003' || key === 'q' || key === 'Q' || key === '\u001b') {
    return { state, action: 'cancel' };
  }
  if (key === '\r' || key === '\n') {
    return { state, action: 'confirm' };
  }
  if (key === 'a' || key === 'A') {
    return { state: applyExactAlign(state), action: 'continue' };
  }
  if (key === ' ') {
    return { state: togglePickerRow(state), action: 'continue' };
  }
  if (key === '\u001b[A' || key === 'k') {
    return { state: movePickerCursor(state, -1), action: 'continue' };
  }
  if (key === '\u001b[B' || key === 'j') {
    return { state: movePickerCursor(state, 1), action: 'continue' };
  }
  return { state, action: 'continue' };
}

function takeCsiSequence(buffer: string): string | null {
  if (!buffer.startsWith('\u001b[')) {
    return null;
  }
  for (let i = 2; i < buffer.length; i += 1) {
    const code = buffer.charCodeAt(i);
    if (code >= 0x40 && code <= 0x7e) {
      return buffer.slice(0, i + 1);
    }
    if (code < 0x20 || code > 0x3f) {
      return buffer.slice(0, i);
    }
  }
  return null;
}

export function consumePickerBuffer(
  buffer: string,
  options: { flushEsc?: boolean } = {},
): { rest: string; keys: string[]; pendingEsc: boolean } {
  const keys: string[] = [];
  let rest = buffer;
  let pendingEsc = false;

  while (rest.length > 0) {
    if (rest[0] !== '\u001b') {
      keys.push(rest[0] ?? '');
      rest = rest.slice(1);
      continue;
    }

    if (rest.length === 1) {
      pendingEsc = true;
      break;
    }

    if (rest[1] === '[') {
      const csi = takeCsiSequence(rest);
      if (csi === null) {
        pendingEsc = true;
        break;
      }
      rest = rest.slice(csi.length);
      if (csi === '\u001b[A' || csi === '\u001b[B') {
        keys.push(csi);
      }
      continue;
    }

    if (rest[1] === 'O') {
      if (rest.length < 3) {
        pendingEsc = true;
        break;
      }
      const seq = rest.slice(0, 3);
      rest = rest.slice(3);
      if (seq === '\u001bOA') {
        keys.push('\u001b[A');
      } else if (seq === '\u001bOB') {
        keys.push('\u001b[B');
      }
      continue;
    }

    keys.push('\u001b');
    rest = rest.slice(1);
  }

  if (options.flushEsc && pendingEsc) {
    if (rest === '\u001b') {
      keys.push('\u001b');
    }
    rest = '';
    pendingEsc = false;
  }

  return { rest, keys, pendingEsc };
}

async function runInteractiveCheckout(
  plan: CheckoutPlan,
  io: {
    stdin: NodeJS.ReadStream;
    stdout: NodeJS.WritableStream;
    isTTY: boolean;
  },
): Promise<Record<string, CasDigest> | null> {
  if (!io.isTTY) {
    throw new VideoFlowError(
      'Interactive checkout needs a TTY. Pass --exact or --keep.',
      4,
      'VALIDATION',
    );
  }

  let state = createPickerState(plan.diffs);
  const stdin = io.stdin;
  const wasRaw = stdin.isTTY ? stdin.isRaw : false;
  if (stdin.isTTY) {
    stdin.setRawMode(true);
  }
  stdin.resume();
  stdin.setEncoding('utf8');

  const redraw = (): void => {
    io.stdout.write(`\u001bc${renderPicker(state, plan.target.id)}`);
  };
  redraw();

  try {
    return await new Promise((resolve, reject) => {
      let buffer = '';
      let settled = false;
      let escTimer: ReturnType<typeof setTimeout> | null = null;

      const clearEscTimer = (): void => {
        if (escTimer !== null) {
          clearTimeout(escTimer);
          escTimer = null;
        }
      };

      const onError = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      };

      const cleanup = (): void => {
        clearEscTimer();
        stdin.off('data', onData);
        stdin.off('error', onError);
        stdin.pause();
        if (stdin.isTTY) {
          stdin.setRawMode(wasRaw);
        }
      };

      const applyKeys = (keys: string[]): boolean => {
        for (const key of keys) {
          const next = applyPickerKey(state, key);
          state = next.state;
          if (next.action === 'cancel') {
            if (!settled) {
              settled = true;
              cleanup();
              resolve(null);
            }
            return true;
          }
          if (next.action === 'confirm') {
            if (!settled) {
              settled = true;
              cleanup();
              resolve(targetAssetsFromPicker(plan, state));
            }
            return true;
          }
          redraw();
        }
        return false;
      };

      const processBuffer = (flushEsc: boolean): void => {
        if (settled) {
          return;
        }
        const consumed = consumePickerBuffer(buffer, { flushEsc });
        buffer = consumed.rest;
        if (applyKeys(consumed.keys)) {
          return;
        }
        if (consumed.pendingEsc) {
          clearEscTimer();
          escTimer = setTimeout(() => {
            escTimer = null;
            processBuffer(true);
          }, ESC_FLUSH_MS);
        }
      };

      const onData = (chunk: string | Buffer): void => {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        clearEscTimer();
        processBuffer(false);
      };

      stdin.on('data', onData);
      stdin.on('error', onError);
    });
  } catch (err) {
    if (stdin.isTTY) {
      stdin.setRawMode(wasRaw);
    }
    throw err;
  }
}

function parseListenPort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_GUI_PORT;
  }
  if (!/^\d+$/.test(raw)) {
    throw new VideoFlowError(
      `Invalid --port ${raw}. Use an integer 0-65535.`,
      4,
      'VALIDATION',
    );
  }
  const port = Number(raw);
  if (port > 65535) {
    throw new VideoFlowError(
      `Invalid --port ${raw}. Use an integer 0-65535.`,
      4,
      'VALIDATION',
    );
  }
  return port;
}

function parseListenHost(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_GUI_HOST;
  }
  return raw.trim();
}

function requirePositional(
  positional: string[],
  index: number,
  name: string,
): string {
  const value = positional[index];
  if (value === undefined || value.trim().length === 0) {
    throw new VideoFlowError(`Missing ${name}.`, 4, 'VALIDATION');
  }
  return value;
}

function formatSnapshotLine(snap: Snapshot, headId: string | null): string {
  const mark = snap.id === headId ? ' [HEAD]' : '';
  return `${snap.id}  ${snap.label}${mark}`;
}

function generateCreateProjectId(): string {
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
    '-',
    String(now.getUTCHours()).padStart(2, '0'),
    String(now.getUTCMinutes()).padStart(2, '0'),
    String(now.getUTCSeconds()).padStart(2, '0'),
  ].join('');
  const suffix = crypto.randomBytes(3).toString('hex');
  return `explainer-${stamp}-${suffix}`;
}

async function dispatch(
  engine: VideoFlowEngineImpl,
  parsed: ParsedArgs,
  io: {
    homeDir: string;
    stdin: NodeJS.ReadStream;
    stdout: NodeJS.WritableStream;
    stderr?: NodeJS.WritableStream;
    capture: { stdout: string; stderr: string };
    isTTY: boolean;
    pathEnv: string;
    explainerDeps?: LocalExplainerDeps;
    heartbeatIntervalMs?: number;
  },
): Promise<number> {
  const writeOut = (text: string): void => {
    io.capture.stdout += text;
  };

  const command = parsed.command;
  if (command === undefined || command === 'help') {
    writeOut(renderHelp());
    return 0;
  }

  if (command === 'workflows') {
    const workflows = engine.listWorkflows();
    if (workflows.length === 0) {
      writeOut('No workflows found.\n');
      return 0;
    }
    for (const workflow of workflows) {
      writeOut(
        `${workflow.id}  ${workflow.name}\n  ${workflow.description}\n  stages: ${workflow.stageIds.join(', ')}\n`,
      );
    }
    return 0;
  }

  if (command === 'openmontage') {
    const sub = parsed.positional[0];
    if (sub !== 'check') {
      throw new VideoFlowError('Usage: vf openmontage check', 4, 'VALIDATION');
    }
    const result = engine.checkOpenMontage({
      agent: parsed.flags.agent,
      pathEnv: io.pathEnv,
    });
    writeOut(
      [
        'OpenMontage preflight OK',
        `dir: ${result.openmontageDir}`,
        `pipeline: ${result.pipelineName}`,
        `python: ${result.pythonBin}`,
        `ffmpeg: ${result.ffmpegBin}`,
        `ffprobe: ${result.ffprobeBin}`,
        `agent: ${result.agentName} (${result.agentBin})`,
        ...(result.deferredChecks.length > 0
          ? [`deferred: ${result.deferredChecks.join(', ')}`]
          : []),
        '',
      ].join('\n'),
    );
    return 0;
  }

  if (command === 'import-openmontage') {
    const pipelineName = requirePositional(parsed.positional, 0, 'pipeline-name');
    const result = engine.importOpenMontage(pipelineName, {
      outWorkflowId: parsed.flags.out,
    });
    writeOut(
      [
        `Imported OpenMontage pipeline "${pipelineName}" -> ${result.relPath}`,
        `workflow: ${result.workflowId}`,
        `stages: ${result.spec.stages.map((s) => s.id).join(', ')}`,
        `Next: review and commit ${result.relPath} before running vf create --workflow ${result.workflowId}`,
        '',
      ].join('\n'),
    );
    return 0;
  }

  if (command === 'create') {
    if (parsed.positional.length !== 1) {
      throw new VideoFlowError(
        'Pass exactly one non-blank topic: vf create "<topic>" --workflow <wf-id>',
        4,
        'VALIDATION',
      );
    }
    const topic = parsed.positional[0]?.trim() ?? '';
    if (topic.length === 0) {
      throw new VideoFlowError(
        'Topic must be a non-blank string: vf create "<topic>" --workflow <wf-id>',
        4,
        'VALIDATION',
      );
    }
    const requestedWorkflow = parsed.flags.workflow;
    if (!requestedWorkflow) {
      throw new VideoFlowError(
        'Pass --workflow <wf-id> for vf create.',
        4,
        'VALIDATION',
      );
    }

    if (requestedWorkflow === 'animated-explainer') {
      const effectiveWorkflowId = 'animated-explainer-local';
      const projectId = parsed.flags.project ?? generateCreateProjectId();
      const meta = await engine.initProject(projectId, effectiveWorkflowId, {
        brief: `${topic}\n`,
      });
      writeOut(
        `Project: ${meta.id}\nworkflow: ${meta.workflowId}\ncommit: ${meta.workflowCommit}\n`,
      );

      let explainerResult: LocalExplainerResult | undefined;
      const executor = createLocalExplainerExecutor({
        pathEnv: io.pathEnv,
        deps: io.explainerDeps,
        onResult: (res) => {
          explainerResult = res;
        },
      });
      const runResult = await engine.runLocalWorkflow(meta.id, executor);
      if (runResult.stoppedAtHumanGate) {
        writeOut(
          `Stage ${runResult.currentStage} outputs are ready. Gate is human. Run vf next ${meta.id} to advance.\n`,
        );
        return 0;
      }
      if (explainerResult) {
        writeOut(`final: ${explainerResult.finalVideoRel}\n`);
        writeOut(
          `probe: video=${explainerResult.probe.hasVideo} audio=${explainerResult.probe.hasAudio} duration=${explainerResult.probe.durationSeconds}s decode_exit=${explainerResult.decodeExitCode}\n`,
        );
        writeOut(`artifacts:\n${explainerResult.artifacts.map((a) => `  - ${a}`).join('\n')}\n`);
      }
      writeOut(`Project ${meta.id} completed.\n`);
      return 0;
    }

    // Check if requestedWorkflow exists in workspace before initProject
    const availableWorkflows = engine.listWorkflows();
    if (!availableWorkflows.some((w) => w.id === requestedWorkflow)) {
      throw new VideoFlowError(
        `Unknown workflow "${requestedWorkflow}". Pass --workflow animated-explainer or a runtime: openmontage workflow.`,
        4,
        'VALIDATION',
      );
    }

    // Check if requestedWorkflow is an OpenMontage runtime workflow
    const projectId = parsed.flags.project ?? generateCreateProjectId();
    const meta = await engine.initProject(projectId, requestedWorkflow, {
      brief: `${topic}\n`,
      requireCleanHead: true,
    });
    const state = await engine.getProjectState(meta.id);
    if (state.workflow.runtime !== 'openmontage') {
      throw new VideoFlowError(
        `Workflow "${requestedWorkflow}" is not supported by vf create. Use --workflow animated-explainer or a runtime: openmontage workflow.`,
        4,
        'VALIDATION',
      );
    }
    writeOut(
      `Project: ${meta.id}\nworkflow: ${meta.workflowId}\ncommit: ${meta.workflowCommit}\n`,
    );
    const cfg = loadConfig(io.homeDir);
    const profile = cfg.agents[parsed.flags.agent ?? cfg.defaultAgent];
    const timeoutMs = resolveStageTimeoutMs({
      flagSec: parsed.flags.timeout,
      profile,
    });
    const ac = new AbortController();
    let signalCount = 0;
    const onSignal = (): void => {
      signalCount += 1;
      if (signalCount === 1) {
        ac.abort();
      } else {
        process.exit(130);
      }
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    process.on('SIGHUP', onSignal);

    const startedAt = Date.now();
    let agentBytes = 0;
    const rawEnvHb = process.env.VF_HEARTBEAT_INTERVAL_MS;
    const hbIntervalMs =
      io.heartbeatIntervalMs ??
      (rawEnvHb && Number.isFinite(Number(rawEnvHb)) && Number(rawEnvHb) > 0
        ? Number(rawEnvHb)
        : 60_000);
    const hbTimer = setInterval(() => {
      const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
      const mm = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
      const ss = String(elapsedSec % 60).padStart(2, '0');
      let curStage = state.metadata.currentStage;
      try {
        curStage = loadProjectMetadata(engine.projectDir(meta.id)).currentStage;
      } catch {
        // fallback to initial stage
      }
      const line = `[vf] stage ${curStage} running ${mm}:${ss}, ${agentBytes} agent bytes\n`;
      if (io.stderr) {
        io.stderr.write(line);
      } else {
        io.capture.stderr += line;
      }
    }, hbIntervalMs);

    let runResult: Awaited<ReturnType<typeof engine.runAllStages>>;
    try {
      runResult = await engine.runAllStages(meta.id, topic, {
        agent: parsed.flags.agent,
        yes: parsed.flags.yes,
        pathEnv: io.pathEnv,
        timeoutMs,
        signal: ac.signal,
        onChunk: (chunk) => {
          agentBytes += Buffer.byteLength(chunk.text, 'utf8');
          if (chunk.stream === 'stdout') {
            io.capture.stdout += chunk.text;
          } else {
            io.capture.stderr += chunk.text;
          }
        },
      });
    } finally {
      clearInterval(hbTimer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGHUP', onSignal);
    }
    if (runResult.timedOut) {
      const latest = await engine.getProjectState(meta.id);
      const msg = `Agent CLI timed out after ${Math.round(timeoutMs / 1000)}s at stage ${runResult.currentStage}. Stage stays ${runResult.currentStage}; HEAD unchanged (${latest.metadata.headSnapshotId ?? 'none'}). Ledger attempt marked reconciliation_required.\n`;
      if (io.stderr) {
        io.stderr.write(msg);
      } else {
        io.capture.stderr += msg;
      }
      return EXIT_CODE.AGENT_TIMEOUT;
    }
    if (runResult.aborted) {
      writeOut('Run aborted.\n');
      return 1;
    }
    if (runResult.validationError) {
      writeOut(`Validation failed at stage ${runResult.currentStage}: ${runResult.validationError}\n`);
      return 4;
    }
    if (runResult.lastExitCode !== null && runResult.lastExitCode !== 0) {
      writeOut(
        `Agent CLI exited ${runResult.lastExitCode}. Stage stays ${runResult.currentStage}.\n`,
      );
      return runResult.lastExitCode;
    }
    if (runResult.stoppedAtHumanGate) {
      writeOut(
        `Stage ${runResult.pendingStage ?? runResult.currentStage} outputs are ready. Gate is human. Run vf next ${meta.id} to advance.\n`,
      );
      return 0;
    }
    if (runResult.finalVideoRel) {
      writeOut(`final: ${runResult.finalVideoRel}\n`);
    }
    if (runResult.completed) {
      writeOut(`Project ${meta.id} completed.\n`);
    }
    return 0;
  }

  if (command === 'resume') {
    const projectId = requirePositional(parsed.positional, 0, 'project-id');
    let explainerResult: LocalExplainerResult | undefined;
    const baseExecutor = createLocalExplainerExecutor({
      pathEnv: io.pathEnv,
      deps: io.explainerDeps,
      onResult: (res) => {
        explainerResult = res;
      },
    });
    const runResult = await engine.runLocalWorkflow(projectId, {
      ...baseExecutor,
      assertWorkflow: (meta) => {
        if (meta.workflowId !== 'animated-explainer-local') {
          throw new VideoFlowError(
            `Project "${meta.id}" uses manual workflow "${meta.workflowId}". Use vf run / vf next instead of vf resume.`,
            4,
            'VALIDATION',
          );
        }
      },
    });
    writeOut(`Project: ${projectId}\n`);
    if (runResult.stoppedAtHumanGate) {
      writeOut(
        `Stage ${runResult.currentStage} outputs are ready. Gate is human. Run vf next ${projectId} to advance.\n`,
      );
      return 0;
    }
    if (explainerResult) {
      writeOut(`final: ${explainerResult.finalVideoRel}\n`);
      writeOut(
        `probe: video=${explainerResult.probe.hasVideo} audio=${explainerResult.probe.hasAudio} duration=${explainerResult.probe.durationSeconds}s decode_exit=${explainerResult.decodeExitCode}\n`,
      );
      writeOut(`artifacts:\n${explainerResult.artifacts.map((a) => `  - ${a}`).join('\n')}\n`);
    }
    writeOut(`Project ${projectId} completed.\n`);
    return 0;
  }

  if (command === 'init') {
    const projectId = requirePositional(parsed.positional, 0, 'project-id');
    const workflowId = parsed.flags.workflow;
    if (!workflowId) {
      throw new VideoFlowError('Pass --workflow <workflow-id>.', 4, 'VALIDATION');
    }
    const meta = await engine.initProject(projectId, workflowId);
    writeOut(
      `Created project ${meta.id}\nworkflow: ${meta.workflowId}\ncommit: ${meta.workflowCommit}\nHEAD: ${meta.headSnapshotId ?? '(none)'}\nstage: ${meta.currentStage}\n`,
    );
    return 0;
  }

  if (command === 'run') {
    const projectId = requirePositional(parsed.positional, 0, 'project-id');
    const instruction = requirePositional(parsed.positional, 1, 'instruction');
    const cfg = loadConfig(io.homeDir);
    const profile = cfg.agents[parsed.flags.agent ?? cfg.defaultAgent];
    const timeoutMs = resolveStageTimeoutMs({
      flagSec: parsed.flags.timeout,
      profile,
    });
    const initialState = await engine.getProjectState(projectId);
    const ac = new AbortController();
    let signalCount = 0;
    const onSignal = (): void => {
      signalCount += 1;
      if (signalCount === 1) {
        ac.abort();
      } else {
        process.exit(130);
      }
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    process.on('SIGHUP', onSignal);

    const startedAt = Date.now();
    let agentBytes = 0;
    const rawEnvHb = process.env.VF_HEARTBEAT_INTERVAL_MS;
    const hbIntervalMs =
      io.heartbeatIntervalMs ??
      (rawEnvHb && Number.isFinite(Number(rawEnvHb)) && Number(rawEnvHb) > 0
        ? Number(rawEnvHb)
        : 60_000);
    const hbTimer = setInterval(() => {
      const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
      const mm = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
      const ss = String(elapsedSec % 60).padStart(2, '0');
      let curStage = initialState.metadata.currentStage;
      try {
        curStage = loadProjectMetadata(engine.projectDir(projectId)).currentStage;
      } catch {
        // fallback to initial stage
      }
      const line = `[vf] stage ${curStage} running ${mm}:${ss}, ${agentBytes} agent bytes\n`;
      if (io.stderr) {
        io.stderr.write(line);
      } else {
        io.capture.stderr += line;
      }
    }, hbIntervalMs);

    try {
      if (parsed.flags.all) {
        const runResult = await engine.runAllStages(projectId, instruction, {
          agent: parsed.flags.agent,
          yes: parsed.flags.yes,
          pathEnv: io.pathEnv,
          timeoutMs,
          signal: ac.signal,
          onChunk: (chunk) => {
            agentBytes += Buffer.byteLength(chunk.text, 'utf8');
            if (chunk.stream === 'stdout') {
              io.capture.stdout += chunk.text;
            } else {
              io.capture.stderr += chunk.text;
            }
          },
        });
        if (runResult.timedOut) {
          const latest = await engine.getProjectState(projectId);
          const msg = `Agent CLI timed out after ${Math.round(timeoutMs / 1000)}s at stage ${runResult.currentStage}. Stage stays ${runResult.currentStage}; HEAD unchanged (${latest.metadata.headSnapshotId ?? 'none'}). Ledger attempt marked reconciliation_required.\n`;
          if (io.stderr) {
            io.stderr.write(msg);
          } else {
            io.capture.stderr += msg;
          }
          return EXIT_CODE.AGENT_TIMEOUT;
        }
        if (runResult.aborted) {
          writeOut('Run aborted.\n');
          return 1;
        }
        if (runResult.validationError) {
          writeOut(`Validation failed at stage ${runResult.currentStage}: ${runResult.validationError}\n`);
          return 4;
        }
        if (runResult.lastExitCode !== null && runResult.lastExitCode !== 0) {
          writeOut(
            `Agent CLI exited ${runResult.lastExitCode}. Stage stays ${runResult.currentStage}.\n`,
          );
          return runResult.lastExitCode;
        }
        for (const snap of runResult.snapshots) {
          writeOut(`Snapshot ${snap.id} (${snap.label})\n`);
        }
        if (runResult.stoppedAtHumanGate) {
          writeOut(
            `Stage ${runResult.pendingStage ?? runResult.currentStage} outputs are ready. Gate is human. Run vf next ${projectId} to advance.\n`,
          );
          return 0;
        }
        if (runResult.finalVideoRel) {
          writeOut(`final: ${runResult.finalVideoRel}\n`);
        }
        if (runResult.completed) {
          writeOut(`Project completed at stage ${runResult.currentStage}.\n`);
        }
        return 0;
      }

      const result = await engine.runStage(projectId, instruction, {
        agent: parsed.flags.agent,
        yes: parsed.flags.yes,
        pathEnv: io.pathEnv,
        timeoutMs,
        signal: ac.signal,
        onChunk: (chunk) => {
          agentBytes += Buffer.byteLength(chunk.text, 'utf8');
          if (chunk.stream === 'stdout') {
            io.capture.stdout += chunk.text;
          } else {
            io.capture.stderr += chunk.text;
          }
        },
      });
      if (result.timedOut) {
        const latest = await engine.getProjectState(projectId);
        const msg = `Agent CLI timed out after ${Math.round(timeoutMs / 1000)}s at stage ${result.currentStage}. Stage stays ${result.currentStage}; HEAD unchanged (${latest.metadata.headSnapshotId ?? 'none'}). Ledger attempt marked reconciliation_required.\n`;
        if (io.stderr) {
          io.stderr.write(msg);
        } else {
          io.capture.stderr += msg;
        }
        return EXIT_CODE.AGENT_TIMEOUT;
      }
      if (result.aborted) {
        writeOut('Run aborted.\n');
        return 1;
      }
      if (result.validationError) {
        writeOut(`Validation failed at stage ${result.currentStage}: ${result.validationError}\n`);
        return 4;
      }
      if (result.exitCode !== 0) {
        writeOut(
          `Agent CLI exited ${result.exitCode ?? 'null'}. Stage stays ${result.currentStage}.\n`,
        );
        return result.exitCode ?? 1;
      }
      const missing = result.outputs.checks
        .filter((check) => check.missing)
        .map((check) => check.pattern);
      if (missing.length > 0) {
        writeOut(
          `Stage ${result.currentStage} is missing outputs:\n${missing.map((item) => `- ${item}`).join('\n')}\n`,
        );
        return 0;
      }
      if (result.autoAdvanced) {
        if (result.snapshot) {
          writeOut(`Snapshot ${result.snapshot.id} (${result.snapshot.label})\n`);
        }
        if (result.status === 'completed') {
          writeOut(`Project completed at stage ${result.currentStage}.\n`);
        } else {
          writeOut(`Advanced to ${result.currentStage}.\n`);
        }
      } else {
        writeOut(
          `Stage ${result.currentStage} outputs are ready. Gate is human. Run vf next to advance.\n`,
        );
      }
      return 0;
    } finally {
      clearInterval(hbTimer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGHUP', onSignal);
    }
  }

  if (command === 'next') {
    const projectId = requirePositional(parsed.positional, 0, 'project-id');
    let approveBudgetUsd: number | undefined;
    if (parsed.flags.approveBudget !== undefined) {
      const n = Number(parsed.flags.approveBudget);
      if (!Number.isFinite(n) || n < 0) {
        throw new VideoFlowError(
          `Invalid --approve-budget value "${parsed.flags.approveBudget}". Expected a non-negative number.`,
          4,
          'VALIDATION',
        );
      }
      approveBudgetUsd = n;
    }
    const result = await engine.advanceStage(projectId, {
      source: 'vf_next',
      ...(approveBudgetUsd !== undefined ? { approveBudgetUsd } : {}),
      pathEnv: io.pathEnv,
    });
    if (result.snapshot) {
      writeOut(`Snapshot ${result.snapshot.id} (${result.snapshot.label})\n`);
    }
    if (result.completed) {
      writeOut(`Project completed at stage ${result.currentStage}.\n`);
    } else {
      writeOut(`Advanced from ${result.previousStage} to ${result.currentStage}.\n`);
    }
    return 0;
  }

  if (command === 'snap') {
    const projectId = requirePositional(parsed.positional, 0, 'project-id');
    const label = parsed.flags.message;
    if (!label) {
      throw new VideoFlowError('Pass -m "<label>".', 4, 'VALIDATION');
    }
    const snap = await engine.createSnapshot(projectId, label);
    writeOut(`Snapshot ${snap.id} (${snap.label})\n`);
    return 0;
  }

  if (command === 'snaps') {
    const projectId = requirePositional(parsed.positional, 0, 'project-id');
    const state = await engine.getProjectState(projectId);
    const snaps = engine.listSnapshots(projectId);
    if (snaps.length === 0) {
      writeOut('No snapshots.\n');
      return 0;
    }
    for (const snap of snaps) {
      writeOut(`${formatSnapshotLine(snap, state.metadata.headSnapshotId)}\n`);
    }
    return 0;
  }

  if (command === 'checkout') {
    const projectId = requirePositional(parsed.positional, 0, 'project-id');
    const snapId = requirePositional(parsed.positional, 1, 'snap-id');
    const plan = await engine.planCheckout(projectId, snapId, {
      force: parsed.flags.force,
    });
    if (plan.dirty && !parsed.flags.force) {
      throw new DirtyWorkspaceError();
    }
    let targetAssets: Record<string, CasDigest>;
    if (parsed.flags.exact || parsed.flags.keep.length > 0) {
      targetAssets = targetAssetsFromPlan(plan, {
        exact: parsed.flags.exact,
        keep: parsed.flags.keep,
      });
    } else {
      const chosen = await runInteractiveCheckout(plan, {
        stdin: io.stdin,
        stdout: io.stdout,
        isTTY: io.isTTY,
      });
      if (chosen === null) {
        writeOut('Checkout cancelled.\n');
        return 1;
      }
      targetAssets = chosen;
    }
    const result = await engine.applyCheckout(projectId, snapId, targetAssets, {
      force: parsed.flags.force,
    });
    if (result.derived) {
      writeOut(
        `Checked out ${snapId}. Derived ${result.headSnapshotId} (parent ${snapId}).\n`,
      );
    } else {
      writeOut(`Checked out ${result.headSnapshotId}. HEAD points at the target snapshot.\n`);
    }
    return 0;
  }

  if (command === 'tui') {
    const projectId = requirePositional(parsed.positional, 0, 'project-id');
    const config = engine.loadConfig();
    return runTui(
      engine,
      projectId,
      {
        stdin: io.stdin,
        stdout: io.stdout,
        isTTY: io.isTTY,
      },
      {
        agents: Object.keys(config.agents).sort(),
        defaultAgent: config.defaultAgent,
      },
    );
  }

  if (command === 'gui') {
    const host = parseListenHost(parsed.flags.host);
    const port = parseListenPort(parsed.flags.port);
    let handle;
    try {
      handle = await startGuiServer({
        engine,
        host,
        port,
        selectedProjectId: parsed.flags.project,
      });
    } catch (err) {
      if (
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code?: unknown }).code === 'EADDRINUSE'
      ) {
        throw new Error(
          `Port ${port} on ${host} is already in use (EADDRINUSE). Try:\n` +
            `  node dist/cli.js gui --port 3457\n` +
            `  npm run gui -- --port 0`,
        );
      }
      throw err;
    }
    const line = `VideoFlow GUI listening at http://${handle.host}:${handle.port}/\n`;
    io.stdout.write(line);
    writeOut(line);
    const stderrWithTty = io.stderr as
      | (NodeJS.WritableStream & { isTTY?: boolean })
      | undefined;
    if (stderrWithTty?.isTTY === true) {
      stderrWithTty.write('请在浏览器打开上述地址。按 Ctrl+C 停止服务。\n');
    }
    await new Promise<void>((resolve, reject) => {
      handle.server.once('error', reject);
      handle.server.once('close', () => resolve());
    });
    return 0;
  }

  if (command === 'budget') {
    const projectId = requirePositional(parsed.positional, 0, 'projectId');
    if (parsed.flags.set !== undefined && parsed.flags.off) {
      throw new VideoFlowError('Cannot combine --set and --off.', 4, 'VALIDATION');
    }
    if (parsed.flags.off) {
      const policy = engine.setBudgetPolicy(projectId, {
        limit: null,
        ...(parsed.flags.currency !== undefined ? { currency: parsed.flags.currency } : {}),
      });
      writeOut(`Budget cap disabled for ${projectId} (currency: ${policy.currency}).\n`);
      return 0;
    }
    if (parsed.flags.set !== undefined) {
      const limit = parseCurrencyAmountToMillionths(parsed.flags.set);
      const policy = engine.setBudgetPolicy(projectId, {
        limit,
        ...(parsed.flags.currency !== undefined ? { currency: parsed.flags.currency } : {}),
      });
      writeOut(
        `Budget set for ${projectId}: ${formatMillionths(policy.limit!, policy.currency)}\n`,
      );
      return 0;
    }
    const summary = engine.getProjectCosts(projectId);
    const policy = summary.policy;
    const totals = summary.totalsByCurrency[policy.currency];
    const spent = totals?.spent ?? 0;
    const reserved = totals?.reserved ?? 0;
    const unknownCount = totals?.unknownCount ?? 0;
    const available = policy.limit === null ? null : Math.max(0, policy.limit - spent - reserved);
    writeOut(`Project: ${projectId}\n`);
    writeOut(`Currency: ${policy.currency}\n`);
    writeOut(
      `Limit: ${policy.limit === null ? 'uncapped' : formatMillionths(policy.limit, policy.currency)}\n`,
    );
    writeOut(`Spent: ${formatMillionths(spent, policy.currency)}\n`);
    writeOut(`Reserved: ${formatMillionths(reserved, policy.currency)}\n`);
    writeOut(
      `Available: ${available === null ? 'uncapped' : formatMillionths(available, policy.currency)}\n`,
    );
    writeOut(`Unknown-price attempts: ${unknownCount}\n`);
    return 0;
  }

  if (command === 'costs') {
    const projectId = requirePositional(parsed.positional, 0, 'projectId');
    if (parsed.flags.reconcile !== undefined) {
      const resolution = parsed.flags.resolution;
      if (resolution !== 'charged' && resolution !== 'not-charged') {
        throw new VideoFlowError(
          'Flag --resolution must be "charged" or "not-charged".',
          4,
          'VALIDATION',
        );
      }
      const actualAmount =
        parsed.flags.amount !== undefined
          ? parseCurrencyAmountToMillionths(parsed.flags.amount)
          : undefined;
      const updated = engine.reconcileCostAttempt(projectId, {
        attemptId: parsed.flags.reconcile,
        resolution,
        ...(actualAmount !== undefined ? { actualAmount } : {}),
        ...(parsed.flags.reason !== undefined ? { reason: parsed.flags.reason } : {}),
      });
      writeOut(
        `Reconciled ${updated.attemptId}: status=${updated.status} amount=${updated.amount === null ? 'unknown' : formatMillionths(updated.amount, updated.currency)} pricing=${updated.pricingStatus}\n`,
      );
      return 0;
    }

    const summary = engine.getProjectCosts(projectId);
    const currencies = Object.keys(summary.totalsByCurrency).sort();
    writeOut(`Project: ${projectId}\n`);
    writeOut(
      `Policy: ${summary.policy.limit === null ? 'uncapped' : formatMillionths(summary.policy.limit, summary.policy.currency)} (${summary.policy.currency})\n`,
    );
    if (currencies.length === 0) {
      writeOut('No cost attempts recorded.\n');
    } else {
      for (const cur of currencies) {
        const t = summary.totalsByCurrency[cur]!;
        writeOut(
          `[${cur}] spent=${formatMillionths(t.spent, cur)} reserved=${formatMillionths(t.reserved, cur)} unknown=${t.unknownCount} settled=${t.settledCount} released=${t.releasedCount} pending_reconcile=${t.reconciliationRequiredCount} total=${t.totalAttempts}\n`,
        );
      }
    }
    if (parsed.flags.details && summary.attempts.length > 0) {
      writeOut('\nDetails:\n');
      for (const a of summary.attempts) {
        const amountStr =
          a.amount === null ? 'unknown' : formatMillionths(a.amount, a.currency);
        const rateStr =
          a.unitRate === null ? 'unknown' : formatMillionths(a.unitRate, a.currency);
        const usageStr = a.usage ? `${a.usage.quantity} ${a.usage.unit}` : 'unknown';
        const target = a.nodeId ?? a.stage ?? '-';
        writeOut(
          `${a.attemptId}  ${a.status}  ${a.operation}  target=${target}  provider=${a.provider}/${a.model}  usage=${usageStr}  rate=${rateStr}  amount=${amountStr}  pricing=${a.pricingStatus}  at=${a.updatedAt}\n`,
        );
      }
    }
    return 0;
  }

  if (command === 'gc') {
    const result = engine.runGc({ dryRun: !parsed.flags.apply });
    if (result.orphans.length === 0) {
      writeOut('No orphan objects.\n');
      return 0;
    }
    if (result.dryRun) {
      writeOut(`Dry run. Orphans: ${result.orphans.length}\n`);
      for (const digest of result.orphans) {
        writeOut(`${digest}\n`);
      }
      writeOut('Pass --apply to delete them.\n');
      return 0;
    }
    writeOut(`Deleted ${result.deleted.length} orphan objects.\n`);
    return 0;
  }

  throw new VideoFlowError(
    `Unknown command "${command}". Run vf --help.`,
    4,
    'VALIDATION',
  );
}

export async function runCli(
  argv: string[],
  options?: CliRunOptions,
): Promise<CliResult> {
  const homeDir = options?.homeDir ?? resolveHomeDir();
  const repoDir = options?.repoDir ?? resolveRepoDir();
  const stdoutStream = options?.stdout ?? process.stdout;
  const stdin = options?.stdin ?? process.stdin;
  const isTTY =
    options?.isTTY ?? Boolean(stdin.isTTY && stdoutStream === process.stdout && process.stdout.isTTY);

  try {
    assertHomeOutsideRepo(homeDir, repoDir);
  } catch (err) {
    if (err instanceof VideoFlowError) {
      return { exitCode: err.exitCode, stdout: '', stderr: `${err.message}\n` };
    }
    throw err;
  }

  if (argv.includes('--version') || argv.includes('-v')) {
    return { exitCode: 0, stdout: `${VERSION}\n`, stderr: '' };
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    return { exitCode: 0, stdout: renderHelp(), stderr: '' };
  }

  const capture = { stdout: '', stderr: '' };
  try {
    const parsed = parseArgs(argv);
    if (parsed.flags.version) {
      return { exitCode: 0, stdout: `${VERSION}\n`, stderr: '' };
    }
    if (parsed.flags.help) {
      return { exitCode: 0, stdout: renderHelp(), stderr: '' };
    }
    const engine = createEngine({ homeDir, repoDir });
    const exitCode = await dispatch(engine, parsed, {
      homeDir,
      stdin,
      stdout: stdoutStream,
      stderr: options?.stderr,
      capture,
      isTTY,
      pathEnv: options?.pathEnv ?? process.env.PATH ?? '',
      explainerDeps: options?.explainerDeps,
      heartbeatIntervalMs: options?.heartbeatIntervalMs,
    });
    return { exitCode, stdout: capture.stdout, stderr: capture.stderr };
  } catch (err) {
    if (err instanceof LocalExplainerFailure) {
      return {
        exitCode: err.exitCode,
        stdout: capture.stdout,
        stderr: `${capture.stderr}${formatSafeFailureSummary(err.diagnostic)}`,
      };
    }
    if (err instanceof VideoFlowError) {
      return {
        exitCode: err.exitCode,
        stdout: capture.stdout,
        stderr: `${capture.stderr}${err.message}\n`,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      stdout: capture.stdout,
      stderr: `${capture.stderr}${message}\n`,
    };
  }
}

export function isDirectRun(
  entry = process.argv[1],
  selfPath = fileURLToPath(import.meta.url),
): boolean {
  if (!entry) {
    return false;
  }
  return (
    resolveThroughExistingAncestor(entry) ===
    resolveThroughExistingAncestor(selfPath)
  );
}

if (isDirectRun()) {
  const result = await runCli(process.argv.slice(2), { stderr: process.stderr });
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}
