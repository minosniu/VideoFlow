#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine, type VideoFlowEngineImpl } from './engine.js';
import { VideoFlowError } from './errors.js';
import {
  assertHomeOutsideRepo,
  assertPosixRelativePath,
  defaultHomeDir,
  resolveThroughExistingAncestor,
} from './paths.js';
import type {
  AssetDiffEntry,
  CasDigest,
  CheckoutPlan,
  Snapshot,
} from './types.js';

export const VERSION = '0.1.0';

export interface CliRunOptions {
  homeDir?: string;
  repoDir?: string;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  isTTY?: boolean;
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
  vf init <project-id> --workflow <workflow-id>
  vf run <project-id> "<instruction>" [--agent <name>]
  vf next <project-id>
  vf snap <project-id> -m "<label>"
  vf snaps <project-id>
  vf checkout <project-id> <snap-id> [--exact] [--force] [--keep <path>...]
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
    } else if (arg === '-m' || arg === '--message') {
      flags.message = takeValue(arg);
    } else if (arg === '--workflow') {
      flags.workflow = takeValue(arg);
    } else if (arg === '--agent') {
      flags.agent = takeValue(arg);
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

function applyPickerKey(
  state: PickerState,
  key: string,
): { state: PickerState; action: 'confirm' | 'cancel' | 'continue' } {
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
      const onData = (chunk: string): void => {
        buffer += chunk;
        while (buffer.length > 0) {
          let key = buffer[0] ?? '';
          if (key === '\u001b' && buffer.length >= 3 && buffer.slice(0, 3) === '\u001b[A') {
            key = '\u001b[A';
            buffer = buffer.slice(3);
          } else if (key === '\u001b' && buffer.length >= 3 && buffer.slice(0, 3) === '\u001b[B') {
            key = '\u001b[B';
            buffer = buffer.slice(3);
          } else if (key === '\u001b' && buffer.length === 1) {
            return;
          } else {
            buffer = buffer.slice(1);
            if (key === '\u001b') {
              key = '\u001b';
            }
          }
          const next = applyPickerKey(state, key);
          state = next.state;
          if (next.action === 'cancel') {
            cleanup();
            resolve(null);
            return;
          }
          if (next.action === 'confirm') {
            cleanup();
            resolve(targetAssetsFromPicker(plan, state));
            return;
          }
          redraw();
        }
      };
      const cleanup = (): void => {
        stdin.off('data', onData);
        stdin.pause();
        if (stdin.isTTY) {
          stdin.setRawMode(wasRaw);
        }
      };
      stdin.on('data', onData);
      stdin.on('error', (err) => {
        cleanup();
        reject(err);
      });
    });
  } catch (err) {
    if (stdin.isTTY) {
      stdin.setRawMode(wasRaw);
    }
    throw err;
  }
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

async function dispatch(
  engine: VideoFlowEngineImpl,
  parsed: ParsedArgs,
  io: {
    stdin: NodeJS.ReadStream;
    stdout: NodeJS.WritableStream;
    capture: { stdout: string; stderr: string };
    isTTY: boolean;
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
    const result = await engine.runStage(projectId, instruction, {
      agent: parsed.flags.agent,
      onChunk: (chunk) => {
        if (chunk.stream === 'stdout') {
          io.capture.stdout += chunk.text;
        } else {
          io.capture.stderr += chunk.text;
        }
      },
    });
    if (result.aborted) {
      writeOut('Run aborted.\n');
      return 1;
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
      writeOut(`Advanced to ${result.currentStage}.\n`);
    } else {
      writeOut(
        `Stage ${result.currentStage} outputs are ready. Gate is human. Run vf next to advance.\n`,
      );
    }
    return 0;
  }

  if (command === 'next') {
    const projectId = requirePositional(parsed.positional, 0, 'project-id');
    const result = await engine.advanceStage(projectId);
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
      stdin,
      stdout: stdoutStream,
      capture,
      isTTY,
    });
    return { exitCode, stdout: capture.stdout, stderr: capture.stderr };
  } catch (err) {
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
  const result = await runCli(process.argv.slice(2));
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}
