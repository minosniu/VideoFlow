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
import { archiveStage, initProject, recoverTaskFromStageRecord, saveSnapshot } from './archive/index.js';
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
import {
  acquireWriteLock,
  createOrGetRemixTask,
  getRemixTaskStatus,
  handoffRemixTask,
  readGeneration,
  readReleaseRequest,
  recordExternalOp,
  releaseWriteLock,
  takeoverWriteLock,
  type ExternalOpPhase,
} from './state/index.js';
import { readTaskStatus } from './archive/status.js';
import { redactValue, validateReceipt } from './contract/index.js';
import { runOpenMontagePreflight, resolveOpenMontageRevision, computeManifestDigest } from './openmontage.js';
import { cloneSnapshotRepo, createRelease, publishSnapshot, verifyRelease } from './release/index.js';
import { restoreCheck, restoreRelease } from './release/restore.js';
import { measureCoverage } from './relations/coverage.js';
import { listAssets, tracePath, type AssetRelationFilter } from './relations/query.js';
import { buildSnapshotGraph, showAssetHistory, showSnapshot } from './relations/show.js';
import {
  buildReleaseGraph,
  formatReleaseGraphDiagnostics,
  formatReleaseGraphMermaid,
} from './relations/release-graph.js';
import { analyzeImpact, type ImpactRequest } from './relations/impact.js';
import { listSnapshots, resolveParentSha } from './git/snapshots.js';
import { dropDerivedIndex, loadDerivedSnapshots, rebuildDerivedIndex } from './index/store.js';
import { switchWorkspace } from './workspaces/switch.js';
import {
  allocateApprovalShortCode,
  consumeApprovalCredential,
  verifyApprovalCredential,
} from './archive/approval.js';
import { readChangeRecord } from './archive/change.js';
import { verifyNativeCheckpoint } from './archive/native.js';
import { assertReworkGate } from './archive/rework.js';
import {
  applyRemix,
  confirmRemix,
  createCandidateRecord,
  invalidateCandidate,
  planRemix,
  readCandidateRecord,
  recordRemixResult,
  reopenRemix,
  recoverOpLog,
  traceRemixMultiLevel,
  traceRemixSource,
  type RemixIntent,
  type RemixPlan,
  type RemixResultEntry,
} from './remix/index.js';
import { importEvidence } from './remix/evidence-import.js';
import { runPipelinePrepare } from './pipeline/prepare.js';
import { runPipelineRelease } from './pipeline/release.js';
import { toErrorJson } from './errors.js';
import { startLocalServer } from './service/server.js';
import { listAttempts, listReleases, traceSceneHistory } from './relations/history.js';
import { diffSnapshots } from './relations/diff.js';
import { beginChange, type ChangeBeginOptions } from './archive/change.js';
import { reworkNext, reworkReverify } from './archive/rework.js';
import { abandonAttempt, getAttemptStatus, pauseAttempt, startAttempt } from './workspaces/attempt.js';
import { resolveCommitSha } from './git/index.js';
import type { ReleaseApproval } from './contract/types.js';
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
  'attempt',
  'attempts',
  'change',
  'rework',
  'archive',
  'pipeline',
  'index',
  'impact',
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
  vf save --repo <project> --paths <a,b> [--message <msg>] [--json]
  vf show [ref] [--ref <ref>] [--repo <project>] [--json]
  vf show --asset <path> [--repo <project>] [--json]
  vf show graph [--repo <project>] [--json]
  vf publish <tag> --repo <project> --project-id <id> --at <sha> --final-path <rel> --final-digest <sha256> --approval-ref <ref> --authorizer <who> [--json]
  vf clone <url> <dir> [--json]
  vf preflight [--json]
  vf project init --repo <project> --project <id> [--issue <ref>] [--json]
  vf receipt begin|end --repo <project> --project <id> --file <receipt.json> [--json]
  vf archive --repo <project> --project <id> --stage <stage> --task <id> --archive-task <id> --run <id> --base <sha> --paths <a,b> [--json]
  vf status --repo <project> --project <id> --task <id> [--run <id>] [--json]
  vf release create --repo <project> --project <id> --release <id|auto> --request <id> --at <sha> --final-path <rel> [--approval-file <file>] [--json]
  vf release verify --repo <project> --release <id> [--json]
  vf attempt start --repo <main> --project <id> --attempt <id> --from <Vn|sha> --task <id> [--issue <ref>] [--requirement-file <file>] [--json]
  vf attempt status|pause|abandon --project <id> --attempt <id> [--reason <text>] [--json]
  vf impact --repo <project> --project <id> --at <Vn|sha> --request <file> [--json]
  vf change begin --repo <ws> --project <id> --attempt <id> --change <id> --task <id> --plan-file <file> [--json]
  vf rework next --repo <ws> --change <id> [--json]
  vf rework reverify --repo <ws> --project <id> --change <id> --stage <stage> --evidence <text> [--json]
  vf releases --repo <project> --project <id> [--mermaid] [--json]
  vf attempts --project <id> [--json]
  vf diff --repo <project> --project <id> --from <Vn|sha> --to <Vn|sha> [--json]
  vf trace --repo <project> --at <snapshotSha|V1> --path <rel> [--json]
  vf trace --repo <project> --project <id> --scene <logicalId> --history [--json]
  vf restore --repo <project> --project <id> --at <Vn|sha> --dest <dir> [--json]
  vf assets --repo <project> --at <snapshotSha|V1> [--stage <stage>] [--relation produced|imported|used|derived] [--coverage] [--json]
  vf restore-check --repo <project> --at <sha> --dest <dir> [--json]
  vf snapshots --repo <project> [--project <id>] [--json]
  vf index rebuild --repo <project> --project <id> [--json]
  vf index drop --project <id> [--json]
  vf switch --repo <project> --project <id> --at <ref> [--expected-generation <n>] [--json]
  vf recover --project <id> [--reason <text>] [--json]
  vf remix plan --repo <project> --file <intent.json> [--json]
  vf remix confirm --repo <project> --plan-file <plan.json> --issue <ISSUE> [--approver <name>] [--supersedes <planId>] [--json]
  vf remix apply --repo <project> --plan-file <plan.json> --request <id> [--attempt <id>] [--change <id>] [--json]
  vf remix reopen --repo <project> --attempt <id> --from <snapshotSha> --reason <text> --stages <s1,s2> [--change <id>] [--project <id>] [--json]
  vf remix task-init --repo <project> --project <id> --issue <ISSUE> --request <commentId> --task <id> --to <owner> --stage <step> --at <sha> [--attempt <id>] [--change <id>] [--json]
  vf remix op --repo <project> --project <id> --task <id> --action <action> --target <objectRef> --phase <intent|executed|receipted|reconciled|unknown> [--receipt <text>] [--json]
  vf remix candidate-create --repo <project> --candidate <C<n>> --attempt <id> --plan-digest <sha> --remix-result <id> --at <sha> --final-path <path> --final-sha256 <sha256> --change <id> [--json]
  vf remix candidate-invalidate --repo <project> --candidate <C<n>> --reason <text> [--json]
  vf remix code-alloc --repo <project> --project <id> --issue <ISSUE> --prefix <P|C> [--json]
  vf remix checkpoint-verify --repo <project> --issue <ISSUE> --task <id> --at <sha> --credential-file <file> [--json]
  vf remix lock-takeover --repo <project> --project <id> --lock-token <token> --to <newOwner> [--json]
  vf remix status --repo <project> --project <id> --issue <ISSUE> --task <id> [--json]
  vf remix handoff --repo <project> --project <id> --task <id> --from <owner> --to <nextOwner> --stage <nextStep> --seq <n> --at <sha> [--json]
  vf remix accept --repo <project> --project <id> --task <id> --to <owner> --stage <step> --seq <n> --at <sha> [--json]
  vf remix result --repo <project> --project <id> --file <result.json> [--json]
  vf pipeline prepare --repo <project> --project <id> --file <handoff.json> [--json]
  vf pipeline release --repo <project> --project <id> --candidate <C#> [--approval-comment <id>] [--release <id|auto>] [--json]
  vf serve --repo <project> [--project <id>] [--port <n>]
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
    mermaid?: boolean;
    repo?: string;
    fixture?: string;
    file?: string;
    kind?: string;
    at?: string;
    path?: string;
    project?: string;
    action?: string;
    attempt?: string;
    change?: string;
    target?: string;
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
    authorizedAuthors?: string;
    candidate?: string;
    credentialFile?: string;
    approvalComment?: string;
    finalPath?: string;
    finalSha256?: string;
    dest?: string;
    op?: string;
    tool?: string;
    allowV1?: boolean;
    relation?: string;
    coverage?: boolean;
    from?: string;
    to?: string;
    parent?: string;
    expectedGeneration?: string;
    requirementFile?: string;
    approvalFile?: string;
    phase?: string;
    planDigest?: string;
    plan?: string;
    planFile?: string;
    prefix?: string;
    approver?: string;
    supersedes?: string;
    lockToken?: string;
    mixPath?: string;
    direction?: string;
    depth?: string;
    remixResult?: string;
    evidence?: string;
    scene?: string;
    history?: boolean;
    receipt?: string;
    reason?: string;
    seq?: string;
    stages?: string;
    sourceRelease?: string;
    source?: string;
    port?: string;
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
    if (arg === '--mermaid') {
      flags.mermaid = true;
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
    if (arg === '--history') {
      flags.history = true;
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
      '--action': 'action',
      '--attempt': 'attempt',
      '--change': 'change',
      '--target': 'target',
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
      '--authorized-authors': 'authorizedAuthors',
      '--candidate': 'candidate',
      '--credential-file': 'credentialFile',
      '--approval-comment': 'approvalComment',
      '--final-path': 'finalPath',
      '--final-sha256': 'finalSha256',
      '--dest': 'dest',
      '--op': 'op',
      '--tool': 'tool',
      '--relation': 'relation',
      '--from': 'from',
      '--to': 'to',
      '--port': 'port',
      '--parent': 'parent',
      '--source': 'source',
      '--expected-generation': 'expectedGeneration',
      '--requirement-file': 'requirementFile',
      '--approval-file': 'approvalFile',
      '--phase': 'phase',
      '--plan-digest': 'planDigest',
      '--plan': 'plan',
      '--plan-file': 'planFile',
      '--prefix': 'prefix',
      '--approver': 'approver',
      '--supersedes': 'supersedes',
      '--lock-token': 'lockToken',
      '--mix-path': 'mixPath',
      '--direction': 'direction',
      '--depth': 'depth',
      '--remix-result': 'remixResult',
      '--evidence': 'evidence',
      '--scene': 'scene',
      '--receipt': 'receipt',
      '--reason': 'reason',
      '--seq': 'seq',
      '--stages': 'stages',
      '--source-release': 'sourceRelease',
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

    if (argv[0] === 'remix' && argv[1] === 'evidence-import') {
      throw new VideoFlowError(
        'Unknown command "remix evidence-import". Retired in v0.5.7; use videoflow/picks/*.json and videoflow/produced/*.json.',
        EXIT_CODE.VALIDATION,
        'VALIDATION',
      );
    }

    if (argv[0] === 'save' || argv[0] === 'show' || argv[0] === 'publish' || argv[0] === 'clone') {
      const cmd = argv[0];
      const wantsJson = argv.includes('--json');
      const readArgFlag = (name: string): string | undefined => {
        const idx = argv.indexOf(`--${name}`);
        if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
        const prefix = `--${name}=`;
        const hit = argv.find((a) => a.startsWith(prefix));
        return hit ? hit.slice(prefix.length) : undefined;
      };
      const positionalArgs: string[] = [];
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i]!;
        if (a === '--json') continue;
        if (a.startsWith('--')) {
          if (!a.includes('=') && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) {
            i += 1;
          }
          continue;
        }
        positionalArgs.push(a);
      }

      if (cmd === 'save') {
        const repoDir = readArgFlag('repo') ?? process.cwd();
        const pathsArg = readArgFlag('paths') ?? '';
        const paths = pathsArg
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean);
        const message = readArgFlag('message');
        const res = saveSnapshot({ repoDir, paths, ...(message ? { message } : {}) });
        return {
          exitCode: 0,
          stdout: wantsJson ? printJson(res) : `${res.status}: ${res.sha}\n${res.summary}\n`,
          stderr: '',
        };
      }

      if (cmd === 'show') {
        const repoDir = readArgFlag('repo') ?? process.cwd();
        const sub = positionalArgs[0];
        if (sub === 'graph') {
          const graph = buildSnapshotGraph(repoDir);
          return {
            exitCode: 0,
            stdout: wantsJson
              ? printJson(graph)
              : `nodes=${graph.nodes.length} edges=${graph.edges.length}\n`,
            stderr: '',
          };
        }
        const assetFlag = readArgFlag('asset');
        if (assetFlag) {
          const hist = showAssetHistory(repoDir, assetFlag);
          return {
            exitCode: 0,
            stdout: wantsJson
              ? printJson(hist)
              : `asset=${hist.asset} rows=${hist.rows.length} refs=${hist.coverage.refsScanned.length}\n`,
            stderr: '',
          };
        }
        const ref = sub ?? readArgFlag('ref') ?? 'HEAD';
        // Preserve legacy `vf show releases` / `vf show attempts` / `vf show history` fallthrough
        if (sub !== 'releases' && sub !== 'attempts' && sub !== 'history') {
          const view = showSnapshot(repoDir, ref);
          return {
            exitCode: 0,
            stdout: wantsJson
              ? printJson(view)
              : `snapshot=${view.sha} assets=${view.allAssets.length} sources=${view.directSources.length}\n`,
            stderr: '',
          };
        }
      }

      if (cmd === 'clone') {
        const url = positionalArgs[0] ?? '';
        const targetDir = positionalArgs[1] ?? '';
        const cloned = cloneSnapshotRepo({ url, targetDir });
        return {
          exitCode: 0,
          stdout: wantsJson
            ? printJson(cloned)
            : `cloned ${cloned.url} -> ${cloned.targetDir} (refs=${cloned.fetchedRefs.length})\n`,
          stderr: '',
        };
      }

      if (cmd === 'publish') {
        const repoDir = readArgFlag('repo') ?? process.cwd();
        const tag = positionalArgs[0] ?? readArgFlag('tag') ?? '';
        const projectId = readArgFlag('project-id') ?? '';
        const snapshotSha = readArgFlag('at') ?? '';
        const finalPath = readArgFlag('final-path') ?? '';
        const expectedFinalDigest = readArgFlag('final-digest') ?? '';
        const approvalRef = readArgFlag('approval-ref') ?? '';
        const authorizer = readArgFlag('authorizer') ?? '';
        const pub = publishSnapshot({
          repoDir,
          tag,
          projectId,
          snapshotSha,
          finalPath,
          expectedFinalDigest,
          approvalRef,
          authorizer,
        });
        return {
          exitCode: 0,
          stdout: wantsJson
            ? printJson(pub)
            : `published ${pub.tag} at ${pub.snapshotSha} (${pub.finalDigest.slice(0, 12)})\n`,
          stderr: '',
        };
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
        const managed = (env?.VF_MANAGED_MODE ?? process.env.VF_MANAGED_MODE) === '1';
        let pendingCredentialPath: string | undefined;
        let pendingDirectPreTagOpKey: string | undefined;
        const releaseProjectId = requireFlag(parsed.flags.project, '--project');
        const releaseRequestId = requireFlag(parsed.flags.request, '--request');
        const priorReleaseReq = managed ? readReleaseRequest(homeDir, releaseProjectId, releaseRequestId) : null;
        let isIdempotentRetry = false;
        if (managed && priorReleaseReq?.status === 'created') {
          const reqSnapshot = requireFlag(parsed.flags.at, '--at');
          if (priorReleaseReq.snapshotSha !== reqSnapshot || (parsed.flags.attempt && priorReleaseReq.attemptId !== parsed.flags.attempt)) {
            throw new VideoFlowError(
              `CONFLICT RELEASE_REQUEST_CONFLICT: requestId ${releaseRequestId} already bound to ${priorReleaseReq.releaseId} (${priorReleaseReq.attemptId}@${priorReleaseReq.snapshotSha})`,
              EXIT_CODE.CONFLICT,
              'CONFLICT',
            );
          }
          const { runGit } = await import('./git/exec.js');
          const tagCheck = runGit(['rev-parse', '-q', '--verify', `refs/tags/${priorReleaseReq.releaseId}`], { cwd: repo, env, allowFail: true });
          if (tagCheck.status !== 0) {
            throw new VideoFlowError(
              `BLOCKED RELEASE_TAG_MISSING: prior release tag ${priorReleaseReq.releaseId} does not exist`,
              EXIT_CODE.BLOCKED,
              'BLOCKED',
            );
          }
          isIdempotentRetry = true;
        }
        if (managed && !isIdempotentRetry) {
          if (!parsed.flags.attempt) {
            throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --attempt is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
          }
          if (!parsed.flags.approvalFile) {
            throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --approval-file is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
          }
          if (!parsed.flags.remixResult) {
            throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --remix-result is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
          }
          if (!parsed.flags.credentialFile) {
            const { resolveApprovalMode } = await import('./config.js');
            if (resolveApprovalMode(homeDir, env) !== 'direct') {
              throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --credential-file is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
            }
          }
          if (!parsed.flags.candidate) {
            throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --candidate is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
          }
          const snapshotSha = requireFlag(parsed.flags.at, '--at');
          const cand = readCandidateRecord(repo, parsed.flags.candidate);
          if (!cand) {
            throw new VideoFlowError(`BLOCKED CANDIDATE_NOT_FOUND: ${parsed.flags.candidate}`, EXIT_CODE.BLOCKED, 'BLOCKED');
          }
          if (cand.invalidated) {
            throw new VideoFlowError(`BLOCKED CANDIDATE_INVALIDATED: ${parsed.flags.candidate}`, EXIT_CODE.BLOCKED, 'BLOCKED');
          }
          if (cand.snapshotSha !== snapshotSha || cand.attemptId !== parsed.flags.attempt || cand.resultId !== parsed.flags.remixResult) {
            throw new VideoFlowError(`BLOCKED CANDIDATE_MISMATCH: candidate ${parsed.flags.candidate} does not match release inputs`, EXIT_CODE.BLOCKED, 'BLOCKED');
          }
          // Verify change record exists and rework todo[] is completely cleared before release
          if (!readChangeRecord(repo, cand.changeId)) {
            throw new VideoFlowError(
              `BLOCKED CHANGE_NOT_FOUND: change record ${cand.changeId} not found for candidate ${parsed.flags.candidate}`,
              EXIT_CODE.BLOCKED,
              'BLOCKED',
            );
          }
          assertReworkGate({ repoDir: repo, changeId: cand.changeId, stage: 'release' });
          // Verify native publish review is completed and approved
          const publishCheckpoint = verifyNativeCheckpoint(repo, 'publish');
          if (publishCheckpoint.status !== 'completed' || publishCheckpoint.human_approved !== true) {
            throw new VideoFlowError(
              'BLOCKED CHECKPOINT_UNAPPROVED: native publish review must be completed and approved before managed release',
              EXIT_CODE.BLOCKED,
              'BLOCKED',
            );
          }
          const ckptTaskId = parsed.flags.task ?? requireFlag(parsed.flags.request, '--request');
          const ckptOpKey = `${ckptTaskId}:native_checkpoint:${snapshotSha}`.replace(/[^a-zA-Z0-9_-]/g, '_');
          const ckptLedgerFile = path.join(homeDir, 'consumed-credentials', `${ckptOpKey}.json`);
          if (!fs.existsSync(ckptLedgerFile)) {
            throw new VideoFlowError(
              `BLOCKED NATIVE_CHECKPOINT_CREDENTIAL_MISSING: no consumed native_checkpoint credential found for task ${ckptTaskId} at ${snapshotSha}`,
              EXIT_CODE.BLOCKED,
              'BLOCKED',
            );
          }
          // Verify remix result record exists in the snapshot tree and matches attemptId before tagging
          const { listTree, showFileAt } = await import('./git/repo.js');
          const snapshotTree = listTree(repo, snapshotSha, env);
          const matchedResultPath = snapshotTree.find(
            (p) => p.startsWith('videoflow/remixes/') && p.includes('/results/') && p.endsWith(`/${parsed.flags.remixResult}.json`),
          );
          if (!matchedResultPath) {
            throw new VideoFlowError(
              `BLOCKED REMIX_RESULT_NOT_FOUND: remix result ${parsed.flags.remixResult} not found in snapshot ${snapshotSha}`,
              EXIT_CODE.BLOCKED,
              'BLOCKED',
            );
          }
          const resultRec = JSON.parse(showFileAt(repo, snapshotSha, matchedResultPath, env)) as { attemptId?: string };
          if (resultRec.attemptId && resultRec.attemptId !== parsed.flags.attempt) {
            throw new VideoFlowError(
              `BLOCKED REMIX_ATTEMPT_MISMATCH: remix result ${matchedResultPath} belongs to attempt ${resultRec.attemptId}, expected ${parsed.flags.attempt}`,
              EXIT_CODE.BLOCKED,
              'REMIX_ATTEMPT_MISMATCH',
            );
          }
          const remixRecPath = `videoflow/remixes/${matchedResultPath.split('/')[2]}.json`;
          if (!snapshotTree.includes(remixRecPath)) {
            throw new VideoFlowError(
              `BLOCKED REMIX_ATTEMPT_MISMATCH: remix plan ${remixRecPath} is missing for result ${matchedResultPath}`,
              EXIT_CODE.BLOCKED,
              'REMIX_ATTEMPT_MISMATCH',
            );
          }
          const remixRec = JSON.parse(showFileAt(repo, snapshotSha, remixRecPath, env)) as { attemptId?: string; planDigest?: string };
          if (!remixRec.attemptId || remixRec.attemptId !== parsed.flags.attempt) {
            throw new VideoFlowError(
              `BLOCKED REMIX_ATTEMPT_MISMATCH: remix record ${remixRecPath} belongs to attempt ${remixRec.attemptId ?? 'missing'}, expected ${parsed.flags.attempt}`,
              EXIT_CODE.BLOCKED,
              'REMIX_ATTEMPT_MISMATCH',
            );
          }
          if (!remixRec.planDigest) {
            throw new VideoFlowError(
              `BLOCKED REMIX_RECORD_INVALID: remix record ${remixRecPath} is missing attemptId or planDigest`,
              EXIT_CODE.BLOCKED,
              'BLOCKED',
            );
          }
          if (remixRec.attemptId !== parsed.flags.attempt) {
            throw new VideoFlowError(
              `BLOCKED REMIX_ATTEMPT_MISMATCH: remix record ${remixRecPath} belongs to attempt ${remixRec.attemptId}, expected ${parsed.flags.attempt}`,
              EXIT_CODE.BLOCKED,
              'BLOCKED',
            );
          }
          const issueRef = parsed.flags.issue ?? requireFlag(parsed.flags.project, '--project');
          const taskId = parsed.flags.task ?? requireFlag(parsed.flags.request, '--request');
          const authors = (env?.VF_AUTHORIZED_AUTHORS ?? process.env.VF_AUTHORIZED_AUTHORS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
          if (authors.length === 0) {
            throw new VideoFlowError('BLOCKED APPROVAL_AUTHORIZED_AUTHORS_MISSING: VF_AUTHORIZED_AUTHORS must be configured in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
          }
          const { resolveApprovalMode } = await import('./config.js');
          if (!parsed.flags.credentialFile && resolveApprovalMode(homeDir, env) === 'direct') {
            const { verifyDirectApproval } = await import('./archive/approval-source.js');
            const { reserveApprovalLedgerEntry } = await import('./archive/approval.js');
            const verifiedDirect = verifyDirectApproval({
              homeDir,
              issueRef,
              taskId,
              code: parsed.flags.candidate!,
              decisionType: 'pre_tag',
              digest: snapshotSha,
              authorizedAuthors: authors,
              ...(parsed.flags.approvalComment ? { commentId: parsed.flags.approvalComment } : {}),
              ...(env ? { env } : {}),
            });
            reserveApprovalLedgerEntry({
              ledgerDir: homeDir,
              credential: verifiedDirect,
              requestId: releaseRequestId,
            });
            pendingDirectPreTagOpKey = verifiedDirect.opKey;
          } else {
            pendingCredentialPath = path.resolve(requireFlag(parsed.flags.credentialFile, '--credential-file'));
            const protectedCredDir = env?.VF_CREDENTIAL_DIR ?? process.env.VF_CREDENTIAL_DIR;
            if (!protectedCredDir) {
              throw new VideoFlowError(
                'BLOCKED APPROVAL_CREDENTIAL_DIR_MISSING: VF_CREDENTIAL_DIR must be configured in managed mode',
                EXIT_CODE.BLOCKED,
                'BLOCKED',
              );
            }
            const realDir = fs.existsSync(protectedCredDir) ? fs.realpathSync(protectedCredDir) : path.resolve(protectedCredDir);
            const realCred = fs.existsSync(pendingCredentialPath) ? fs.realpathSync(pendingCredentialPath) : pendingCredentialPath;
            if (!realCred.startsWith(`${realDir}${path.sep}`)) {
              throw new VideoFlowError(
                `BLOCKED APPROVAL_CREDENTIAL_PATH_FORBIDDEN: credential file must be inside protected dir ${protectedCredDir}`,
                EXIT_CODE.BLOCKED,
                'BLOCKED',
              );
            }
            const verifiedCred = verifyApprovalCredential({
              credentialPath: pendingCredentialPath,
              authorizedAuthors: authors,
              issueRef,
              taskId,
              decisionType: 'pre_tag',
              digest: snapshotSha,
              opKey: `${taskId}:pre_tag:${snapshotSha}`,
              ledgerDir: homeDir,
            });
            // B9: claim comment BEFORE tagging so a reused comment can never create a tag
            const { claimApprovalComment } = await import('./archive/approval.js');
            claimApprovalComment({
              ledgerDir: homeDir,
              commentId: verifiedCred.commentId,
              issueRef: verifiedCred.issueRef,
              taskId: verifiedCred.taskId,
              code: verifiedCred.code,
              digest: verifiedCred.digest,
            });
          }
        }
        const approval = parsed.flags.approvalFile
          ? (readJsonFile(path.resolve(parsed.flags.approvalFile)) as ReleaseApproval)
          : undefined;
        const approvalRef = approval?.approvalRef ?? parsed.flags.authorization ?? (managed ? undefined : 'auth-001');
        if (!approvalRef) {
          throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: approvalRef or --authorization is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
        }
        const result = createRelease({
          repoDir: repo,
          homeDir,
          projectId: requireFlag(parsed.flags.project, '--project'),
          releaseId: requireFlag(parsed.flags.release, '--release'),
          requestId: requireFlag(parsed.flags.request, '--request'),
          attemptId: parsed.flags.attempt ?? 'first-cut',
          snapshotSha: requireFlag(parsed.flags.at, '--at'),
          finalPath: requireFlag(parsed.flags.finalPath, '--final-path'),
          approvalRef,
          ...(approval ? { approval } : {}),
          ...(parsed.flags.sourceRelease ? { sourceReleaseId: parsed.flags.sourceRelease } : {}),
          ...(parsed.flags.remixResult ? { remixResultId: parsed.flags.remixResult } : {}),
          allowRealV1: parsed.flags.allowV1 === true,
          env,
        });
        if (pendingCredentialPath) {
          consumeApprovalCredential({ credentialPath: pendingCredentialPath, ledgerDir: homeDir });
        } else if (pendingDirectPreTagOpKey) {
          const { finalizeApprovalLedgerEntry } = await import('./archive/approval.js');
          finalizeApprovalLedgerEntry({ ledgerDir: homeDir, opKey: pendingDirectPreTagOpKey });
        }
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

    if (parsed.command === 'attempt') {
      const projectId = requireFlag(parsed.flags.project, '--project');
      const attemptId = requireFlag(parsed.flags.attempt, '--attempt');
      if (parsed.subcommand === 'start') {
        const result = startAttempt({
          repoDir: path.resolve(requireFlag(parsed.flags.repo, '--repo')),
          homeDir,
          projectId,
          attemptId,
          from: requireFlag(parsed.flags.from, '--from'),
          taskId: requireFlag(parsed.flags.task, '--task'),
          issueRef: parsed.flags.issue,
          requirementFile: parsed.flags.requirementFile
            ? path.resolve(parsed.flags.requirementFile)
            : undefined,
          env,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson({ ok: true, ...result }) : `${result.attempt.worktreePath}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'status') {
        const attempt = getAttemptStatus(homeDir, projectId, attemptId);
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson({ ok: true, attempt }) : `${attempt.status}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'pause') {
        const attempt = pauseAttempt(homeDir, projectId, attemptId, parsed.flags.reason);
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson({ ok: true, attempt }) : `${attempt.status}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'abandon') {
        const attempt = abandonAttempt(homeDir, projectId, attemptId, parsed.flags.reason);
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson({ ok: true, attempt }) : `${attempt.status}\n`,
          stderr: '',
        };
      }
      throw new VideoFlowError('Usage: vf attempt start|status|pause|abandon', EXIT_CODE.VALIDATION, 'VALIDATION');
    }

    if (parsed.command === 'impact') {
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      const at = requireFlag(parsed.flags.at, '--at');
      const snapshotSha = resolveCommitSha(repo, at, env);
      const reqFile = requireFlag(parsed.flags.request, '--request');
      const request = readJsonFile(path.resolve(reqFile)) as ImpactRequest;
      const result = analyzeImpact({
        repoDir: repo,
        snapshotSha,
        projectId: requireFlag(parsed.flags.project, '--project'),
        request,
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson(result) : `${result.todo.length}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'change' && parsed.subcommand === 'begin') {
      const plan = readJsonFile(path.resolve(requireFlag(parsed.flags.planFile, '--plan-file'))) as ChangeBeginOptions['plan'];
      const result = beginChange({
        repoDir: path.resolve(requireFlag(parsed.flags.repo, '--repo')),
        projectId: requireFlag(parsed.flags.project, '--project'),
        attemptId: requireFlag(parsed.flags.attempt, '--attempt'),
        changeId: requireFlag(parsed.flags.change, '--change'),
        taskId: requireFlag(parsed.flags.task, '--task'),
        sourceReleaseId: parsed.flags.sourceRelease,
        plan,
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson({ ok: true, ...result }) : `${result.path}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'rework') {
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      const changeId = requireFlag(parsed.flags.change, '--change');
      if (parsed.subcommand === 'next') {
        const result = reworkNext({ repoDir: repo, changeId });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(result) : `${result.next?.stage ?? 'done'}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'reverify') {
        const result = reworkReverify({
          repoDir: repo,
          projectId: requireFlag(parsed.flags.project, '--project'),
          changeId,
          stage: requireFlag(parsed.flags.stage, '--stage'),
          evidence: requireFlag(parsed.flags.evidence, '--evidence'),
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson({ ok: true, ...result }) : `${result.path}\n`,
          stderr: '',
        };
      }
      throw new VideoFlowError('Usage: vf rework next|reverify', EXIT_CODE.VALIDATION, 'VALIDATION');
    }

    if (parsed.command === 'releases') {
      const repoDir = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      if (parsed.flags.mermaid) {
        if (parsed.flags.json) {
          throw new VideoFlowError('--mermaid cannot be combined with --json.', EXIT_CODE.VALIDATION, 'VALIDATION');
        }
        const projectId = requireFlag(parsed.flags.project, '--project');
        const graph = buildReleaseGraph({ repoDir, projectId, env });
        return {
          exitCode: 0,
          stdout: formatReleaseGraphMermaid(graph),
          stderr: formatReleaseGraphDiagnostics(graph),
        };
      }
      const result = listReleases({
        repoDir,
        projectId: parsed.flags.project ?? 'unknown',
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson(result) : `${result.items.length}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'attempts') {
      const result = listAttempts({
        homeDir,
        projectId: requireFlag(parsed.flags.project, '--project'),
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson(result) : `${result.items.length}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'diff') {
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      let fromSha: string;
      let toSha: string;
      if (parsed.flags.at && parsed.flags.parent) {
        toSha = resolveCommitSha(repo, parsed.flags.at, env);
        const parentIndex = Number.parseInt(parsed.flags.parent, 10);
        if (!Number.isInteger(parentIndex) || parentIndex < 1) {
          throw new VideoFlowError('--parent must be a positive integer (1-based).', EXIT_CODE.VALIDATION, 'VALIDATION');
        }
        fromSha = resolveParentSha(repo, toSha, parentIndex, env);
      } else {
        fromSha = resolveCommitSha(repo, requireFlag(parsed.flags.from, '--from'), env);
        toSha = resolveCommitSha(repo, requireFlag(parsed.flags.to, '--to'), env);
      }
      const result = diffSnapshots({
        repoDir: repo,
        projectId: parsed.flags.project ?? 'unknown',
        fromSha,
        toSha,
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson(result) : `${result.items.length}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'snapshots') {
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      const result = parsed.flags.project
        ? loadDerivedSnapshots({
            homeDir,
            repoDir: repo,
            projectId: parsed.flags.project,
            env,
          })
        : listSnapshots(repo, env);
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson(result) : `${result.snapshots.length}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'index') {
      const projectId = requireFlag(parsed.flags.project, '--project');
      if (parsed.subcommand === 'rebuild') {
        const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
        const info = rebuildDerivedIndex({
          homeDir,
          repoDir: repo,
          projectId,
          env,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(info) : `${info.backend}:${info.snapshotCount}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'drop') {
        const dropped = dropDerivedIndex(homeDir, projectId);
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(dropped) : `${dropped.removed.length}\n`,
          stderr: '',
        };
      }
      throw new VideoFlowError(
        `Unknown index subcommand "${parsed.subcommand ?? ''}". Use rebuild or drop.`,
        EXIT_CODE.VALIDATION,
        'VALIDATION',
      );
    }

    if (parsed.command === 'switch') {
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      const projectId = requireFlag(parsed.flags.project, '--project');
      const at = requireFlag(parsed.flags.at, '--at');
      const expectedGeneration = parsed.flags.expectedGeneration
        ? Number.parseInt(parsed.flags.expectedGeneration, 10)
        : undefined;
      const record = switchWorkspace({
        homeDir,
        repoDir: repo,
        projectId,
        at,
        ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson(record) : `${record.worktreeDir}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'restore') {
      const result = restoreRelease({
        repoDir: path.resolve(requireFlag(parsed.flags.repo, '--repo')),
        projectId: parsed.flags.project ?? 'unknown',
        at: requireFlag(parsed.flags.at, '--at'),
        destDir: path.resolve(requireFlag(parsed.flags.dest, '--dest')),
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson({ ok: true, ...result }) : `${result.destDir}\n`,
        stderr: '',
      };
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
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      const projectId = parsed.flags.project ?? path.basename(repo);
      if (parsed.flags.source) {
        if (parsed.flags.direction || parsed.flags.depth) {
          const dir = (parsed.flags.direction ?? 'both') as 'backward' | 'forward' | 'both';
          const depth = parsed.flags.depth ? Number(parsed.flags.depth) : 8;
          const result = traceRemixMultiLevel({
            repoDir: repo,
            sourceQuery: parsed.flags.source,
            direction: dir,
            depth,
            at: parsed.flags.at ?? 'HEAD',
            homeDir,
            projectId,
            env,
          });
          return {
            exitCode: 0,
            stdout: parsed.flags.json ? printJson(result) : `${result.levels.length}\n`,
            stderr: '',
          };
        }
        const hits = traceRemixSource({
          repoDir: repo,
          sourceQuery: parsed.flags.source,
          at: parsed.flags.at ?? 'HEAD',
          homeDir,
          projectId,
          includeUnknown: true,
          env,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson({ format: 1, source: parsed.flags.source, hits }) : `${hits.length}\n`,
          stderr: '',
        };
      }
      if (parsed.flags.scene && parsed.flags.history) {
        const result = traceSceneHistory({
          repoDir: repo,
          projectId: parsed.flags.project ?? 'unknown',
          logicalSceneId: parsed.flags.scene,
          env,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(result) : `${result.items.length}\n`,
          stderr: '',
        };
      }
      const result = tracePath({
        repoDir: repo,
        at: requireFlag(parsed.flags.at, '--at'),
        path: requireFlag(parsed.flags.path, '--path'),
        homeDir,
        projectId,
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
        homeDir,
        projectId: parsed.flags.project ?? path.basename(repo),
        env,
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson(result) : `${result.items.length}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'serve') {
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      const projectId = parsed.flags.project ?? path.basename(repo);
      const port = parsed.flags.port ? Number.parseInt(parsed.flags.port, 10) : 0;
      const srv = await startLocalServer({
        homeDir,
        repoDir: repo,
        projectId,
        port,
        env,
      });
      process.stdout.write(`${JSON.stringify({ ok: true, host: srv.host, port: srv.port, url: srv.url })}\n`);
      await new Promise<void>((resolve) => {
        const shutdown = () => {
          void srv.close().finally(() => resolve());
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
      });
      return { exitCode: 0, stdout: '', stderr: '' };
    }

    if (parsed.command === 'recover') {
      const projectId = requireFlag(parsed.flags.project, '--project');
      const result = recoverOpLog({
        homeDir,
        projectId,
        ...(parsed.flags.reason ? { reason: parsed.flags.reason } : {}),
      });
      return {
        exitCode: 0,
        stdout: parsed.flags.json ? printJson(result) : `${result.recovered}\n`,
        stderr: '',
      };
    }

    if (parsed.command === 'remix') {
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      if (parsed.subcommand === 'plan') {
        const intentPath = path.resolve(requireFlag(parsed.flags.file, '--file'));
        const intent = readJsonFile(intentPath) as RemixIntent;
        const plan = planRemix({ repoDir: repo, homeDir, intent, env });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(plan) : `${plan.planId}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'confirm') {
        const planPath = path.resolve(requireFlag(parsed.flags.planFile, '--plan-file'));
        const plan = readJsonFile(planPath) as RemixPlan;
        const managed = (env?.VF_MANAGED_MODE ?? process.env.VF_MANAGED_MODE) === '1';
        if (managed && !parsed.flags.issue) {
          throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --issue is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
        }
        if (managed && !parsed.flags.approver) {
          throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --approver is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
        }
        let confirmCredPath: string | undefined;
        let confirmDirectCred: { opKey: string; commentId: string } | undefined;
        if (managed) {
          const { resolveApprovalMode } = await import('./config.js');
          const authors = (env?.VF_AUTHORIZED_AUTHORS ?? process.env.VF_AUTHORIZED_AUTHORS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
          if (authors.length === 0) {
            throw new VideoFlowError('BLOCKED APPROVAL_AUTHORIZED_AUTHORS_MISSING: VF_AUTHORIZED_AUTHORS must be configured in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
          }
          const taskId = parsed.flags.task ?? plan.planId;
          if (!parsed.flags.credentialFile && resolveApprovalMode(homeDir, env) === 'direct') {
            const { findApprovalCodeForDigest, reserveApprovalLedgerEntry, finalizeApprovalLedgerEntry } = await import('./archive/approval.js');
            const { verifyDirectApproval } = await import('./archive/approval-source.js');
            const issueRef = parsed.flags.issue!;
            const code =
              parsed.flags.candidate ??
              findApprovalCodeForDigest({ stateDir: homeDir, issueRef, taskId, digest: plan.planDigest, prefix: 'P' }) ??
              'P1';
            const cred = verifyDirectApproval({
              homeDir,
              issueRef,
              taskId,
              code,
              decisionType: 'plan_confirm',
              digest: plan.planDigest,
              authorizedAuthors: authors,
              ...(parsed.flags.approvalComment ? { commentId: parsed.flags.approvalComment } : {}),
              ...(env ? { env } : {}),
            });
            reserveApprovalLedgerEntry({ ledgerDir: homeDir, credential: cred, requestId: `${taskId}-confirm` });
            confirmDirectCred = { opKey: cred.opKey, commentId: cred.commentId };
          } else {
          if (!parsed.flags.credentialFile) {
            const { resolveApprovalMode } = await import('./config.js');
            if (resolveApprovalMode(homeDir, env) !== 'direct') {
              throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --credential-file is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
            }
          }
          confirmCredPath = path.resolve(requireFlag(parsed.flags.credentialFile, '--credential-file'));
          const protectedConfirmDir = env?.VF_CREDENTIAL_DIR ?? process.env.VF_CREDENTIAL_DIR;
          if (!protectedConfirmDir) {
            throw new VideoFlowError(
              'BLOCKED APPROVAL_CREDENTIAL_DIR_MISSING: VF_CREDENTIAL_DIR must be configured in managed mode',
              EXIT_CODE.BLOCKED,
              'BLOCKED',
            );
          }
          const realDir = fs.existsSync(protectedConfirmDir) ? fs.realpathSync(protectedConfirmDir) : path.resolve(protectedConfirmDir);
          const realCred = fs.existsSync(confirmCredPath) ? fs.realpathSync(confirmCredPath) : confirmCredPath;
          if (!realCred.startsWith(`${realDir}${path.sep}`)) {
            throw new VideoFlowError(
              `BLOCKED APPROVAL_CREDENTIAL_PATH_FORBIDDEN: credential file must be inside protected dir ${protectedConfirmDir}`,
              EXIT_CODE.BLOCKED,
              'BLOCKED',
            );
          }
          verifyApprovalCredential({
            credentialPath: confirmCredPath,
            authorizedAuthors: authors,
            issueRef: parsed.flags.issue!,
            taskId,
            decisionType: 'plan_confirm',
            digest: plan.planDigest,
            opKey: `${taskId}:plan_confirm:${plan.planDigest}`,
            ledgerDir: homeDir,
          });
          }
        }
        const confirmation = confirmRemix({
          homeDir,
          plan,
          approver: parsed.flags.approver ?? parsed.flags.issue ?? 'creator',
          issueRef: parsed.flags.issue ?? 'ISSUE-UNKNOWN',
          ...(parsed.flags.supersedes ? { supersedes: parsed.flags.supersedes } : {}),
        });
        if (confirmCredPath) {
          consumeApprovalCredential({ credentialPath: confirmCredPath, ledgerDir: homeDir });
        } else if (confirmDirectCred) {
          const { finalizeApprovalLedgerEntry } = await import('./archive/approval.js');
          finalizeApprovalLedgerEntry({ ledgerDir: homeDir, opKey: confirmDirectCred.opKey });
        }
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(confirmation) : `${confirmation.planId}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'apply') {
        const planPath = path.resolve(requireFlag(parsed.flags.planFile, '--plan-file'));
        const plan = readJsonFile(planPath) as RemixPlan;
        const requestId = requireFlag(parsed.flags.request, '--request');
        const managedApply = (env?.VF_MANAGED_MODE ?? process.env.VF_MANAGED_MODE) === '1';
        if (managedApply && !parsed.flags.attempt) {
          throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --attempt is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
        }
        const applied = applyRemix({
          homeDir,
          repoDir: repo,
          plan,
          requestId,
          ...(parsed.flags.attempt ? { attemptId: parsed.flags.attempt } : {}),
          ...(parsed.flags.change ? { changeId: parsed.flags.change } : {}),
          env,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(applied) : `${applied.recordPath}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'reopen') {
        const attemptId = requireFlag(parsed.flags.attempt, '--attempt');
        const fromSnapshotSha = requireFlag(parsed.flags.from, '--from');
        const reason = requireFlag(parsed.flags.reason, '--reason');
        const stagesRaw = requireFlag(parsed.flags.stages, '--stages');
        const reopened = reopenRemix({
          homeDir,
          repoDir: repo,
          attemptId,
          fromSnapshotSha,
          reason,
          stages: stagesRaw.split(',').map((s) => s.trim()).filter(Boolean),
          ...(parsed.flags.change ? { changeId: parsed.flags.change } : {}),
          ...(parsed.flags.project ? { projectId: parsed.flags.project } : {}),
          env,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(reopened) : `${reopened.changeRecordPath}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'task-init') {
        const projectId = requireFlag(parsed.flags.project, '--project');
        const issueRef = requireFlag(parsed.flags.issue, '--issue');
        const requestCommentId = requireFlag(parsed.flags.request, '--request');
        const taskId = requireFlag(parsed.flags.task, '--task');
        const owner = requireFlag(parsed.flags.to, '--to');
        const step = requireFlag(parsed.flags.stage, '--stage');
        const headSha = requireFlag(parsed.flags.at, '--at');
        const generation = readGeneration(homeDir, projectId);
        const task = createOrGetRemixTask({
          homeDir,
          projectId,
          issueRef,
          requestCommentId,
          taskId,
          owner,
          step,
          generation,
          headSha,
          ...(parsed.flags.attempt ? { attemptId: parsed.flags.attempt } : {}),
          ...(parsed.flags.planFile ? { planId: parsed.flags.planFile } : {}),
          ...(parsed.flags.change ? { changeId: parsed.flags.change } : {}),
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(task) : `${task.taskId}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'op') {
        const projectId = requireFlag(parsed.flags.project, '--project');
        const taskId = requireFlag(parsed.flags.task, '--task');
        const action = requireFlag(parsed.flags.action, '--action');
        const objectRef = requireFlag(parsed.flags.target, '--target');
        const phase = requireFlag(parsed.flags.phase, '--phase') as ExternalOpPhase;
        const res = recordExternalOp({
          homeDir,
          projectId,
          taskId,
          action,
          objectRef,
          phase,
          ...(parsed.flags.receipt ? { receipt: parsed.flags.receipt } : {}),
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(res) : `${res.op.opKey}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'candidate-create') {
        const res = createCandidateRecord({
          repoDir: repo,
          candidateId: requireFlag(parsed.flags.candidate, '--candidate'),
          attemptId: requireFlag(parsed.flags.attempt, '--attempt'),
          planDigest: requireFlag(parsed.flags.planDigest ?? parsed.flags.planFile, '--plan-digest'),
          resultId: requireFlag(parsed.flags.remixResult, '--remix-result'),
          snapshotSha: requireFlag(parsed.flags.at, '--at'),
          finalPath: requireFlag(parsed.flags.finalPath, '--final-path'),
          finalSha256: requireFlag(parsed.flags.finalSha256 ?? parsed.flags.authorization, '--final-sha256'),
          changeId: requireFlag(parsed.flags.change, '--change'),
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(res) : `${res.record.candidateId}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'candidate-invalidate') {
        const res = invalidateCandidate({
          repoDir: repo,
          candidateId: requireFlag(parsed.flags.candidate, '--candidate'),
          reason: requireFlag(parsed.flags.reason, '--reason'),
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(res) : `${res.candidateId}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'code-alloc') {
        const projectId = requireFlag(parsed.flags.project, '--project');
        const issueRef = requireFlag(parsed.flags.issue, '--issue');
        const rawPrefix = parsed.flags.prefix ?? parsed.flags.stage;
        if (rawPrefix !== 'P' && rawPrefix !== 'C') {
          throw new VideoFlowError(
            `INVALID_PREFIX: --prefix must be P or C (got "${rawPrefix ?? ''}")`,
            EXIT_CODE.VALIDATION,
            'VALIDATION',
          );
        }
        let linkTaskId: string | undefined;
        let linkDigest: string | undefined;
        if (parsed.flags.planFile) {
          const planData = readJsonFile(path.resolve(parsed.flags.planFile)) as { planDigest?: string };
          if (typeof planData.planDigest === 'string' && planData.planDigest.length > 0) {
            linkDigest = planData.planDigest;
            linkTaskId = parsed.flags.task ?? projectId;
          }
        }
        const code = allocateApprovalShortCode({
          stateDir: homeDir,
          issueRef,
          prefix: rawPrefix,
          ...(linkTaskId && linkDigest ? { taskId: linkTaskId, digest: linkDigest } : {}),
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json
            ? printJson({ code, issueRef, prefix: rawPrefix, ...(linkDigest ? { digest: linkDigest } : {}) })
            : `${code}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'checkpoint-verify') {
        const issueRef = requireFlag(parsed.flags.issue, '--issue');
        const taskId = requireFlag(parsed.flags.task, '--task');
        const snapshotSha = requireFlag(parsed.flags.at, '--at');
        const authors = (env?.VF_AUTHORIZED_AUTHORS ?? process.env.VF_AUTHORIZED_AUTHORS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        if (authors.length === 0) {
          throw new VideoFlowError(
            'BLOCKED APPROVAL_AUTHORIZED_AUTHORS_MISSING: VF_AUTHORIZED_AUTHORS must be configured in managed mode',
            EXIT_CODE.BLOCKED,
            'BLOCKED',
          );
        }
        const { resolveApprovalMode } = await import('./config.js');
        if (!parsed.flags.credentialFile && resolveApprovalMode(homeDir, env) === 'direct') {
          const { findApprovalCodeForDigest, reserveApprovalLedgerEntry, finalizeApprovalLedgerEntry } = await import('./archive/approval.js');
          const { verifyDirectApproval } = await import('./archive/approval-source.js');
          const code =
            parsed.flags.candidate ??
            findApprovalCodeForDigest({ stateDir: homeDir, issueRef, taskId, digest: snapshotSha, prefix: 'C' }) ??
            'C1';
          const cred = verifyDirectApproval({
            homeDir,
            issueRef,
            taskId,
            code,
            decisionType: 'native_checkpoint',
            digest: snapshotSha,
            authorizedAuthors: authors,
            ...(parsed.flags.approvalComment ? { commentId: parsed.flags.approvalComment } : {}),
            ...(env ? { env } : {}),
          });
          const reqId = `${taskId}-checkpoint-verify`;
          reserveApprovalLedgerEntry({ ledgerDir: homeDir, credential: cred, requestId: reqId });
          finalizeApprovalLedgerEntry({ ledgerDir: homeDir, opKey: cred.opKey });
          return {
            exitCode: 0,
            stdout: parsed.flags.json ? printJson({ ok: true, mode: 'direct', code, taskId, snapshotSha, commentId: cred.commentId }) : `${snapshotSha}\n`,
            stderr: '',
          };
        }
        const credFile = path.resolve(requireFlag(parsed.flags.credentialFile, '--credential-file'));
        const protectedDir = env?.VF_CREDENTIAL_DIR ?? process.env.VF_CREDENTIAL_DIR;
        if (!protectedDir) {
          throw new VideoFlowError(
            'BLOCKED APPROVAL_CREDENTIAL_DIR_MISSING: VF_CREDENTIAL_DIR must be configured in managed mode',
            EXIT_CODE.BLOCKED,
            'BLOCKED',
          );
        }
        const realDir = fs.existsSync(protectedDir) ? fs.realpathSync(protectedDir) : path.resolve(protectedDir);
        const realCred = fs.existsSync(credFile) ? fs.realpathSync(credFile) : credFile;
        if (!realCred.startsWith(`${realDir}${path.sep}`)) {
          throw new VideoFlowError(
            `BLOCKED APPROVAL_CREDENTIAL_PATH_FORBIDDEN: credential file must be inside protected dir ${protectedDir}`,
            EXIT_CODE.BLOCKED,
            'BLOCKED',
          );
        }
        const opKey = `${taskId}:native_checkpoint:${snapshotSha}`;
        verifyApprovalCredential({
          credentialPath: credFile,
          authorizedAuthors: authors,
          issueRef,
          taskId,
          decisionType: 'native_checkpoint',
          digest: snapshotSha,
          opKey,
          ledgerDir: homeDir,
        });
        const consumed = consumeApprovalCredential({ credentialPath: credFile, ledgerDir: homeDir });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(consumed) : `${consumed.code}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'lock-takeover') {
        const projectId = requireFlag(parsed.flags.project, '--project');
        const expectedToken = requireFlag(parsed.flags.lockToken ?? parsed.flags.receipt, '--lock-token');
        const newOwner = requireFlag(parsed.flags.to, '--to');
        const lock = takeoverWriteLock(homeDir, projectId, expectedToken, newOwner);
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(lock) : `${lock.token}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'status') {
        const projectId = requireFlag(parsed.flags.project, '--project');
        const issueRef = requireFlag(parsed.flags.issue, '--issue');
        const taskId = requireFlag(parsed.flags.task, '--task');
        const status = getRemixTaskStatus({ homeDir, projectId, issueRef, taskId });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(status) : `${status.taskId} ${status.step} ${status.owner}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'handoff') {
        const projectId = requireFlag(parsed.flags.project, '--project');
        const taskId = requireFlag(parsed.flags.task, '--task');
        const expectedOwner = requireFlag(parsed.flags.from, '--from');
        const nextOwner = requireFlag(parsed.flags.to, '--to');
        const nextStep = requireFlag(parsed.flags.stage, '--stage');
        const managed = (env?.VF_MANAGED_MODE ?? process.env.VF_MANAGED_MODE) === '1';
        if (managed && parsed.flags.seq === undefined) {
          throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --seq is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
        }
        if (managed && !parsed.flags.at) {
          throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --at is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
        }
        const expectedSeq = Number(parsed.flags.seq ?? '0');
        const generation = readGeneration(homeDir, projectId);
        const headSha = parsed.flags.at ?? '0'.repeat(40);
        const res = handoffRemixTask({
          homeDir,
          projectId,
          taskId,
          expectedSeq,
          expectedOwner,
          nextOwner,
          nextStep,
          generation,
          headSha,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(res) : `${res.task.handoffSeq}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'accept') {
        const projectId = requireFlag(parsed.flags.project, '--project');
        const taskId = requireFlag(parsed.flags.task, '--task');
        const owner = requireFlag(parsed.flags.to, '--to');
        const step = requireFlag(parsed.flags.stage, '--stage');
        const managed = (env?.VF_MANAGED_MODE ?? process.env.VF_MANAGED_MODE) === '1';
        if (managed && parsed.flags.seq === undefined) {
          throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --seq is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
        }
        if (managed && !parsed.flags.at) {
          throw new VideoFlowError('BLOCKED MANAGED_FLAG_REQUIRED: --at is required in managed mode', EXIT_CODE.BLOCKED, 'BLOCKED');
        }
        const expectedSeq = Number(parsed.flags.seq ?? '0');
        const generation = readGeneration(homeDir, projectId);
        const headSha = parsed.flags.at ?? '0'.repeat(40);
        const res = handoffRemixTask({
          homeDir,
          projectId,
          taskId,
          expectedSeq,
          expectedOwner: owner,
          nextOwner: owner,
          nextStep: step,
          generation,
          headSha,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(res) : `${res.task.handoffSeq}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'result') {
        const filePath = path.resolve(requireFlag(parsed.flags.file, '--file'));
        const payload = readJsonFile(filePath) as {
          planId: string;
          resultId: string;
          entries: RemixResultEntry[];
        };
        const projectId = requireFlag(parsed.flags.project, '--project');
        const recorded = recordRemixResult({
          repoDir: repo,
          homeDir,
          projectId,
          saveSnapshot: true,
          planId: payload.planId,
          resultId: payload.resultId,
          ...(parsed.flags.mixPath ? { mixPath: parsed.flags.mixPath } : {}),
          entries: payload.entries,
          env,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(recorded) : `${recorded.recordPath}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'evidence-import') {
        const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
        const projectId = requireFlag(parsed.flags.project, '--project');
        const planId = requireFlag(parsed.flags.plan, '--plan');
        const specFile = path.resolve(requireFlag(parsed.flags.file, '--file'));
        const result = importEvidence({
          repoDir: repo,
          homeDir,
          projectId,
          planId,
          specFile,
          env,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(result) : `${result.status} ${result.commitSha}\n`,
          stderr: '',
        };
      }
      throw new VideoFlowError(
        `Unknown remix subcommand "${parsed.subcommand ?? ''}". Use plan, confirm, apply, result, or evidence-import.`,
        EXIT_CODE.VALIDATION,
        'VALIDATION',
      );
    }

    if (parsed.command === 'pipeline') {
      const repo = path.resolve(requireFlag(parsed.flags.repo, '--repo'));
      const projectId = requireFlag(parsed.flags.project, '--project');
      if (parsed.subcommand === 'prepare') {
        const specPath = path.resolve(requireFlag(parsed.flags.file, '--file'));
        const result = runPipelinePrepare({ repoDir: repo, homeDir, projectId, specPath, env });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(result) : `${result.candidate}\n`,
          stderr: '',
        };
      }
      if (parsed.subcommand === 'release') {
        const candidate = requireFlag(parsed.flags.candidate, '--candidate');
        const releaseId = parsed.flags.release ?? 'auto';
        const approvalRef = parsed.flags.authorization ?? 'auth-001';
        const result = runPipelineRelease({
          repoDir: repo,
          homeDir,
          projectId,
          candidate,
          releaseId,
          approvalRef,
          ...(parsed.flags.approvalComment ? { commentId: parsed.flags.approvalComment } : {}),
          env,
        });
        return {
          exitCode: 0,
          stdout: parsed.flags.json ? printJson(result) : `${result.tagObjectId}\n`,
          stderr: '',
        };
      }
      throw new VideoFlowError('Usage: vf pipeline prepare|release', EXIT_CODE.VALIDATION, 'VALIDATION');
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
    const wantsJson = argv.includes('--json');
    if (err instanceof VideoFlowError) {
      return {
        exitCode: err.exitCode,
        stdout: wantsJson ? printJson(toErrorJson(err, { step: argv[0] ?? 'cli' })) : '',
        stderr: `${err.message}\n`,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      stdout: wantsJson ? printJson(toErrorJson(err, { step: argv[0] ?? 'cli' })) : '',
      stderr: `${message}\n`,
    };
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
