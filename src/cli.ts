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
import { archiveStage, initProject, recoverTaskFromStageRecord } from './archive/index.js';
import {
  assertBeginBudget,
  reserveBeginBudget,
  settleBeginBudget,
} from './archive/budget-gate.js';
import { assertRepoProjectId, verifyReceiptAuthorization } from './archive/providers.js';
import {
  readReceipt,
  recordReceiptSideEffects,
  writeReceipt,
} from './archive/receipts.js';
import { acquireWriteLock, releaseWriteLock } from './state/index.js';
import { readTaskStatus } from './archive/status.js';
import { redactValue, validateReceipt } from './contract/index.js';
import { runOpenMontagePreflight, resolveOpenMontageRevision, computeManifestDigest } from './openmontage.js';
import { createRelease, verifyRelease } from './release/index.js';
import { restoreCheck } from './release/restore.js';
import { measureCoverage } from './relations/coverage.js';
import { listAssets, tracePath, type AssetRelationFilter } from './relations/query.js';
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

const RESERVED_COMMANDS = new Set<string>();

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
  vf project init --repo <project> --project <id> [--issue <ref>] [--json]
  vf receipt begin|end --repo <project> --project <id> --file <receipt.json> [--json]
  vf archive --repo <project> --project <id> --stage <stage> --task <id> --archive-task <id> --run <id> --base <sha> --paths <a,b> [--json]
  vf status --repo <project> --project <id> --task <id> [--run <id>] [--json]
  vf release create --repo <project> --project <id> --release <id> --request <id> --at <sha> --final-path <rel> [--json]
  vf release verify --repo <project> --release <id> [--json]
  vf trace --repo <project> --at <snapshotSha|V1> --path <rel> [--json]
  vf assets --repo <project> --at <snapshotSha|V1> [--stage <stage>] [--relation produced|imported|used|derived] [--coverage] [--json]
  vf restore-check --repo <project> --at <sha> --dest <dir> [--json]
  vf contract check --repo <project> [--json]
  vf contract check --fixture <dir> [--json]

VideoFlow reads OpenMontage results and stores snapshots in Git.
It does not launch agents. Home: $VIDEOFLOW_HOME (default ~/.videoflow).
Release V1 stays reserved unless --allow-v1 is set, and still requires verified authorization.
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
    project?: string;
    attempt?: string;
    change?: string;
    task?: string;
    archiveTask?: string;
    run?: string;
    stage?: string;
    issue?: string;
    base?: string;
    generation?: string;
    paths?: string;
    retry?: string;
    release?: string;
    request?: string;
    authorization?: string;
    finalPath?: string;
    dest?: string;
    op?: string;
    tool?: string;
    allowV1?: boolean;
    relation?: string;
    coverage?: boolean;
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
    if (arg === '--allow-v1') {
      flags.allowV1 = true;
      continue;
    }
    if (arg === '--coverage') {
      flags.coverage = true;
      continue;
    }
    const valueFlags: Record<string, keyof ParsedCli['flags']> = {
      '--repo': 'repo',
      '--fixture': 'fixture',
      '--file': 'file',
      '--kind': 'kind',
      '--at': 'at',
      '--path': 'path',
      '--project': 'project',
      '--attempt': 'attempt',
      '--change': 'change',
      '--task': 'task',
      '--archive-task': 'archiveTask',
      '--run': 'run',
      '--stage': 'stage',
      '--issue': 'issue',
      '--base': 'base',
      '--generation': 'generation',
      '--paths': 'paths',
      '--retry': 'retry',
      '--release': 'release',
      '--request': 'request',
      '--authorization': 'authorization',
      '--final-path': 'finalPath',
      '--dest': 'dest',
      '--op': 'op',
      '--tool': 'tool',
      '--relation': 'relation',
    };
    if (arg in valueFlags) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('-')) {
        throw new VideoFlowError(`Flag ${arg} needs a value.`, EXIT_CODE.VALIDATION, 'VALIDATION');
      }
      const key = valueFlags[arg]!;
      (flags as Record<string, unknown>)[key] = value;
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

function requireFlag(value: string | undefined, name: string): string {
  if (value === undefined || value.trim() === '') {
    throw new VideoFlowError(`Missing ${name}.`, EXIT_CODE.VALIDATION, 'VALIDATION');
  }
  return value;
}

function splitPaths(value: string | undefined): string[] {
  if (value === undefined || value.trim() === '') {
    return [];
  }
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function omPins(env: NodeJS.ProcessEnv): { omRevision?: string; manifestDigest?: string } {
  const omDir = env.OPENMONTAGE_DIR;
  if (!omDir) {
    return {
      omRevision: env.VF_OM_REVISION,
      manifestDigest: env.VF_OM_MANIFEST_DIGEST,
    };
  }
  const manifest = `${omDir}/pipeline_defs/animated-explainer.yaml`;
  return {
    omRevision: resolveOpenMontageRevision(omDir) ?? env.VF_OM_REVISION,
    manifestDigest: fs.existsSync(manifest) ? computeManifestDigest(manifest) : env.VF_OM_MANIFEST_DIGEST,
  };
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

    if (parsed.command === 'project') {
      if (parsed.subcommand !== 'init') {
        throw new VideoFlowError('Usage: vf project init --repo <project> --project <id>', EXIT_CODE.VALIDATION, 'VALIDATION');
      }
      const pins = omPins(env);
      const result = initProject({
        repoDir: path.resolve(requireFlag(parsed.flags.repo, '--repo')),
        homeDir,
        projectId: requireFlag(parsed.flags.project, '--project'),
        issueRef: parsed.flags.issue,
        omRevision: pins.omRevision,
        manifestDigest: pins.manifestDigest,
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson({ ok: true, ...result }) : `${result.attemptSha}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'receipt') {
      if (parsed.subcommand !== 'begin' && parsed.subcommand !== 'end') {
        throw new VideoFlowError('Usage: vf receipt begin|end --repo <project> --file <receipt.json>', EXIT_CODE.VALIDATION, 'VALIDATION');
      }
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      const projectId = requireFlag(parsed.flags.project, '--project');
      const receipt = validateReceipt(redactValue(readJsonFile(requireFlag(parsed.flags.file, '--file'))));
      if (receipt.projectId !== projectId) {
        throw new VideoFlowError(
          `receipt projectId ${receipt.projectId} does not match --project ${projectId}`,
          EXIT_CODE.VALIDATION,
          'VALIDATION',
        );
      }
      assertRepoProjectId(repo, projectId);
      if (parsed.subcommand === 'begin' && receipt.status !== 'started') {
        throw new VideoFlowError('receipt begin requires status started.', EXIT_CODE.VALIDATION, 'VALIDATION');
      }
      if (parsed.subcommand === 'end' && receipt.status === 'started') {
        throw new VideoFlowError('receipt end requires a finished status.', EXIT_CODE.VALIDATION, 'VALIDATION');
      }
      const lock = acquireWriteLock(homeDir, projectId, `receipt-${receipt.opId}`);
      try {
        const authorization = verifyReceiptAuthorization(repo, receipt);
        const receiptPathWritten = path.join(repo, 'videoflow', 'receipts', receipt.runId, `${receipt.opId}.json`);
        if (parsed.subcommand === 'begin') {
          const existing = readReceipt(repo, receipt.runId, receipt.opId);
          if (existing !== null && existing.status !== 'started') {
            throw new VideoFlowError(
              `BLOCKED RECEIPT_EXISTS: ${receipt.opId} is already finished`,
              EXIT_CODE.BLOCKED,
              'BLOCKED',
            );
          }
          if (existing !== null && existing.status === 'started') {
            const existingEstimate = assertBeginBudget(homeDir, projectId, repo, existing, authorization);
            const retryEstimate = assertBeginBudget(homeDir, projectId, repo, receipt, authorization);
            if (retryEstimate !== existingEstimate) {
              throw new VideoFlowError(
                `BLOCKED BUDGET_RETRY_MISMATCH: ${receipt.opId} retry estimate does not match the started receipt`,
                EXIT_CODE.BLOCKED,
                'BLOCKED',
              );
            }
            reserveBeginBudget(homeDir, projectId, existing, existingEstimate);
            return {
              exitCode: 0,
              stdout: parsed.flags.json
                ? printJson({ ok: true, path: receiptPathWritten, receipt: existing, reused: true })
                : `${receiptPathWritten}\n`,
              stderr: '',
            };
          }
          const estimate = assertBeginBudget(homeDir, projectId, repo, receipt, authorization);
          reserveBeginBudget(homeDir, projectId, receipt, estimate);
          const written = writeReceipt(repo, receipt);
          recordReceiptSideEffects(homeDir, projectId, written);
          return {
            exitCode: 0,
            stdout: parsed.flags.json
              ? printJson({ ok: true, path: receiptPathWritten, receipt: written })
              : `${receiptPathWritten}\n`,
            stderr: '',
          };
        }
        if (receipt.cost?.currency !== undefined && receipt.cost.currency !== 'USD') {
          throw new VideoFlowError(
            `BLOCKED BUDGET_CURRENCY: ${receipt.opId} settlement currency ${receipt.cost.currency} is not USD`,
            EXIT_CODE.BLOCKED,
            'BLOCKED',
          );
        }
        if (receipt.cost?.status === 'known') {
          if (
            receipt.cost.amountMillionths === undefined ||
            !Number.isSafeInteger(receipt.cost.amountMillionths) ||
            receipt.cost.amountMillionths < 0
          ) {
            throw new VideoFlowError(
              `BLOCKED COST_UNKNOWN: settled amount for ${receipt.opId} must be a non-negative integer of millionths`,
              EXIT_CODE.BLOCKED,
              'BLOCKED',
            );
          }
        }
        const written = writeReceipt(repo, receipt);
        recordReceiptSideEffects(homeDir, projectId, written);
        settleBeginBudget(homeDir, projectId, written.runId, written.opId);
        return {
          exitCode: 0,
          stdout: parsed.flags.json
            ? printJson({ ok: true, path: receiptPathWritten, receipt: written })
            : `${receiptPathWritten}\n`,
          stderr: '',
        };
      } finally {
        releaseWriteLock(homeDir, projectId, lock.token);
      }
    }

    if (parsed.command === 'archive') {
      const pins = omPins(env);
      const result = archiveStage({
        repoDir: path.resolve(requireFlag(parsed.flags.repo, '--repo')),
        homeDir,
        projectId: requireFlag(parsed.flags.project, '--project'),
        attemptId: parsed.flags.attempt ?? 'first-cut',
        changeId: parsed.flags.change ?? 'initial-production',
        taskId: requireFlag(parsed.flags.task, '--task'),
        archiveTaskId: requireFlag(parsed.flags.archiveTask, '--archive-task'),
        runId: requireFlag(parsed.flags.run, '--run'),
        stage: requireFlag(parsed.flags.stage, '--stage'),
        issueRef: parsed.flags.issue ?? 'ISSUE-local',
        baseSha: requireFlag(parsed.flags.base, '--base'),
        generation: parsed.flags.generation ? Number(parsed.flags.generation) : undefined,
        paths: splitPaths(parsed.flags.paths),
        retryCount: parsed.flags.retry ? Number(parsed.flags.retry) : undefined,
        omRevision: pins.omRevision,
        manifestDigest: pins.manifestDigest,
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson({ ok: true, ...result }) : `${result.snapshotSha}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'status') {
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      const projectId = requireFlag(parsed.flags.project, '--project');
      const taskId = requireFlag(parsed.flags.task, '--task');
      try {
        const result = readTaskStatus(repo, homeDir, projectId, taskId, env);
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson({ ok: true, ...result }) : `${result.snapshotSha}\n`,
          stderr: '',
        };
      } catch (err) {
        if (parsed.flags.run) {
          const snapshotSha = recoverTaskFromStageRecord(repo, parsed.flags.run, env);
          return {
            exitCode: 0,
            stdout: parsed.flags.json
              ? printJson({ ok: true, taskId, snapshotSha, runId: parsed.flags.run, recovered: true })
              : `${snapshotSha}\n`,
            stderr: '',
          };
        }
        throw err;
      }
    }

    if (parsed.command === 'release') {
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      if (parsed.subcommand === 'create') {
        const result = createRelease({
          repoDir: repo,
          homeDir,
          projectId: requireFlag(parsed.flags.project, '--project'),
          releaseId: requireFlag(parsed.flags.release, '--release'),
          requestId: requireFlag(parsed.flags.request, '--request'),
          attemptId: parsed.flags.attempt ?? 'first-cut',
          snapshotSha: requireFlag(parsed.flags.at, '--at'),
          finalPath: requireFlag(parsed.flags.finalPath, '--final-path'),
          approvalRef: parsed.flags.authorization ?? 'auth-001',
          allowRealV1: parsed.flags.allowV1 === true,
          env,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson({ ok: true, ...result }) : `${result.tagObjectId}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'verify') {
        const result = verifyRelease({
          repoDir: repo,
          releaseId: requireFlag(parsed.flags.release, '--release'),
          env,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson({ ok: true, ...result }) : `${result.snapshotSha}\n`,
          stderr: '',
        };
      }
      throw new VideoFlowError('Usage: vf release create|verify', EXIT_CODE.VALIDATION, 'VALIDATION');
    }

    if (parsed.command === 'restore-check') {
      const result = restoreCheck({
        repoDir: path.resolve(requireFlag(parsed.flags.repo, '--repo')),
        snapshotSha: requireFlag(parsed.flags.at, '--at'),
        destDir: path.resolve(requireFlag(parsed.flags.dest, '--dest')),
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson({ ok: true, ...result }) : 'restore ok\n',
        stderr: '',
      };
    }

    if (parsed.command === 'trace') {
      const result = tracePath({
        repoDir: path.resolve(requireFlag(parsed.flags.repo, '--repo')),
        at: requireFlag(parsed.flags.at, '--at'),
        path: requireFlag(parsed.flags.path, '--path'),
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson(result) : `${result.snapshotSha}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'assets') {
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      const at = requireFlag(parsed.flags.at, '--at');
      if (parsed.flags.coverage) {
        const snapshotSha = /^[0-9a-f]{40}$/.test(at)
          ? at
          : verifyRelease({ repoDir: repo, releaseId: at, env }).snapshotSha;
        const report = measureCoverage(repo, snapshotSha, env);
        return {
          exitCode: report.ratio === 1 ? 0 : EXIT_CODE.BLOCKED,
          stdout: parsed.flags.json ? printJson({ format: 1, ...report }) : `${report.ratio}\n`,
          stderr: report.ratio === 1 ? '' : `BLOCKED COVERAGE_INCOMPLETE: ${report.missing.join(', ')}\n`,
        };
      }
      const relation = parsed.flags.relation as AssetRelationFilter | undefined;
      if (
        relation !== undefined &&
        !['produced', 'imported', 'used', 'derived'].includes(relation)
      ) {
        throw new VideoFlowError(
          'vf assets --relation must be produced, imported, used, or derived.',
          EXIT_CODE.VALIDATION,
          'VALIDATION',
        );
      }
      const result = listAssets({
        repoDir: repo,
        at,
        stage: parsed.flags.stage,
        relation,
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson(result) : `${result.items.length}\n`,
        stderr: '',
      };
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
