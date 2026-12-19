#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import {
  readContractFixtureDir,
  readContractTree,
  validateContractRecord,
  type ContractRecordKind,
} from './contract/index.js';
import { readJsonFile } from './contract/json.js';
import { EXIT_CODE, NotImplementedError, VideoFlowError } from './errors.js';
import { runOpenMontagePreflight } from './openmontage.js';
import {
  assertHomeOutsideRepo,
  defaultHomeDir,
  resolveThroughExistingAncestor,
} from './paths.js';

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
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  pathEnv?: string;
  env?: NodeJS.ProcessEnv;
}

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const RESERVED_COMMANDS = new Set([
  'project',
  'receipt',
  'archive',
  'status',
  'release',
  'trace',
  'assets',
  'restore-check',
]);

const REMOVED_COMMANDS = new Set([
  'run',
  'create',
  'snap',
  'snaps',
  'checkout',
  'gui',
  'tui',
  'init',
  'resume',
  'next',
  'workflows',
  'import-openmontage',
  'gc',
  'budget',
  'costs',
  'openmontage',
]);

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
  return `vf ${version} — VideoFlow

Usage:
  vf --help
  vf --version
  vf preflight [--json]
  vf project init
  vf receipt begin|end
  vf archive
  vf status
  vf release create|verify
  vf trace --repo <project> --at <snapshotSha|V1> --path <rel> [--json]
  vf assets --repo <project> --at <snapshotSha|V1> [--json]
  vf restore-check
  vf contract check --repo <project> [--json]
  vf contract check --fixture <dir> [--json]

VideoFlow reads OpenMontage results and stores snapshots in Git.
It does not launch agents. Home: $VIDEOFLOW_HOME (default ~/.videoflow).
`;
}

interface ParsedCli {
  command: string | undefined;
  subcommand: string | undefined;
  flags: {
    help: boolean;
    version: boolean;
    json: boolean;
    repo?: string;
    fixture?: string;
    file?: string;
    kind?: string;
    at?: string;
    path?: string;
  };
}

export function parseArgs(argv: string[]): ParsedCli {
  const flags: ParsedCli['flags'] = {
    help: false,
    version: false,
    json: false,
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      flags.version = true;
      continue;
    }
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (arg === '--repo' || arg === '--fixture' || arg === '--file' || arg === '--kind' || arg === '--at' || arg === '--path') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('-')) {
        throw new VideoFlowError(`Flag ${arg} needs a value.`, EXIT_CODE.VALIDATION, 'VALIDATION');
      }
      if (arg === '--repo') flags.repo = value;
      if (arg === '--fixture') flags.fixture = value;
      if (arg === '--file') flags.file = value;
      if (arg === '--kind') flags.kind = value;
      if (arg === '--at') flags.at = value;
      if (arg === '--path') flags.path = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new VideoFlowError(`Unknown flag "${arg}".`, EXIT_CODE.VALIDATION, 'VALIDATION');
    }
    positional.push(arg);
  }
  return {
    command: positional[0],
    subcommand: positional[1],
    flags,
  };
}

function printJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function runContractCheck(parsed: ParsedCli): CliResult {
  if (parsed.flags.file) {
    if (!parsed.flags.kind) {
      throw new VideoFlowError(
        'vf contract check --file needs --kind.',
        EXIT_CODE.VALIDATION,
        'VALIDATION',
      );
    }
    const record = validateContractRecord(
      parsed.flags.kind as ContractRecordKind,
      readJsonFile(parsed.flags.file),
    );
    const payload = { ok: true, kind: parsed.flags.kind, record };
    return {
      exitCode: 0,
      stdout: parsed.flags.json ? printJson(payload) : `valid ${parsed.flags.kind}\n`,
      stderr: '',
    };
  }

  const loaded = parsed.flags.fixture
    ? readContractFixtureDir(path.resolve(parsed.flags.fixture))
    : parsed.flags.repo
      ? readContractTree(path.resolve(parsed.flags.repo))
      : null;
  if (loaded === null) {
    throw new VideoFlowError(
      'Usage: vf contract check --repo <project> | --fixture <dir> | --file <json> --kind <kind>',
      EXIT_CODE.VALIDATION,
      'VALIDATION',
    );
  }
  const payload = {
    ok: true,
    format: 1,
    records: loaded.map((item) => ({ kind: item.kind, path: item.relPath })),
  };
  return {
    exitCode: 0,
    stdout: parsed.flags.json
      ? printJson(payload)
      : `validated ${loaded.length} contract records\n`,
    stderr: '',
  };
}

export async function runCli(argv: string[], options?: CliRunOptions): Promise<CliResult> {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? resolveHomeDir(env);
  const repoDir = options?.repoDir ?? resolveRepoDir();

  try {
    assertHomeOutsideRepo(homeDir, repoDir);
  } catch (err) {
    if (err instanceof VideoFlowError) {
      return { exitCode: err.exitCode, stdout: '', stderr: `${err.message}\n` };
    }
    throw err;
  }

  try {
    if (argv.includes('--version') || argv.includes('-v')) {
      return { exitCode: 0, stdout: `${VERSION}\n`, stderr: '' };
    }
    if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
      const parsedHelp = argv.length === 0 ? null : parseArgs(argv);
      if (argv.length === 0 || parsedHelp?.flags.help || parsedHelp?.command === undefined) {
        return { exitCode: 0, stdout: renderHelp(), stderr: '' };
      }
    }

    const parsed = parseArgs(argv);
    if (parsed.flags.version) {
      return { exitCode: 0, stdout: `${VERSION}\n`, stderr: '' };
    }
    if (parsed.flags.help || parsed.command === undefined || parsed.command === 'help') {
      return { exitCode: 0, stdout: renderHelp(), stderr: '' };
    }

    if (REMOVED_COMMANDS.has(parsed.command) || parsed.command === 'gui' || parsed.command === 'tui') {
      throw new VideoFlowError(
        `Unknown command "${parsed.command}". Run vf --help.`,
        EXIT_CODE.VALIDATION,
        'VALIDATION',
      );
    }

    if (parsed.command === 'preflight') {
      const config = loadConfig(homeDir);
      const result = runOpenMontagePreflight({
        config,
        env,
        pathEnv: options?.pathEnv ?? env.PATH ?? '',
      });
      const payload = {
        ok: true,
        openmontageDir: result.openmontageDir,
        projectsDir: result.projectsDir,
        pipelineName: result.pipelineName,
        omRevision: result.omRevision,
        manifestDigest: result.manifestDigest,
        pythonBin: result.pythonBin,
        ffmpegBin: result.ffmpegBin,
        ffprobeBin: result.ffprobeBin,
        gitLfsBin: result.gitLfsBin,
      };
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson(payload) : 'preflight ok\n',
        stderr: '',
      };
    }

    if (parsed.command === 'contract') {
      if (parsed.subcommand !== 'check') {
        throw new VideoFlowError(
          'Usage: vf contract check --repo <project> [--json]',
          EXIT_CODE.VALIDATION,
          'VALIDATION',
        );
      }
      return runContractCheck(parsed);
    }

    if (RESERVED_COMMANDS.has(parsed.command)) {
      throw new NotImplementedError(
        parsed.subcommand ? `${parsed.command} ${parsed.subcommand}` : parsed.command,
      );
    }

    throw new VideoFlowError(
      `Unknown command "${parsed.command}". Run vf --help.`,
      EXIT_CODE.VALIDATION,
      'VALIDATION',
    );
  } catch (err) {
    if (err instanceof VideoFlowError) {
      return { exitCode: err.exitCode, stdout: '', stderr: `${err.message}\n` };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { exitCode: 1, stdout: '', stderr: `${message}\n` };
  }
}

async function main(): Promise<void> {
  const result = await runCli(process.argv.slice(2));
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
const self = fileURLToPath(import.meta.url);
if (entry === self) {
  void main();
}
