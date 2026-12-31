#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeWorkspaceId } from './features/cart/index.js';
import { EXIT_CODE, VideoFlowError } from './errors.js';
import { doctorExitCode, renderDoctorText, runDoctor } from './doctor/index.js';
import { applyInit, parseInitArgs, renderHumanReport } from './init/index.js';
import { normalizeLfsExt, parseLfsThreshold } from './git/lfs-policy.js';
import { createReleaseTag, normalizeCommitSha } from './git/release.js';
import { buildReleaseGraph, toMermaidReleaseGraph } from './features/graph/index.js';
import { resolveImplicitWorktreeRoot, assertRepoValue } from './repo-target.js';
import { saveCartPlan, saveSnapshot } from './save.js';
import { validateSaveCommitRequest } from './save-plan.js';
import { loadAccessToken, MAX_PUBLIC_ORIGINS, parsePublicOrigin } from './service/auth.js';
import { startServer } from './service/server.js';
import { runShare } from './service/share.js';
import { resolveSkillPath } from './skill-path.js';

function readPackageVersion(): string {
  const pkgPath = new URL('../package.json', import.meta.url);
  const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
  if (typeof raw.version !== 'string' || raw.version.length === 0) {
    throw new Error('package.json is missing a non-empty string "version".');
  }
  return raw.version;
}

const VERSION = readPackageVersion();

const HELP_TEXT = `VideoFlow v${VERSION}

Usage:
  vf serve [--repo <dir>] [--port <n>] [--public-origin <https://host>] [--read-only]
  vf share [--repo <dir>] [--port <n>] [--allow-write] [--json]
  vf doctor [--repo <dir>] [--lfs-threshold <bytes>] [--lfs-ext <ext>]... [--json]
  vf init --repo <dir> [--dry-run] [--layout openmontage|minimal] [--branch <name>] [--lfs-threshold <bytes>] [--lfs-ext <ext>]... [--multica] [--json]
  vf init --dry-run [--layout openmontage|minimal] [--branch <name>] [--lfs-threshold <bytes>] [--lfs-ext <ext>]... [--multica] [--json]
  vf save [--repo <dir>] --paths <paths...> [--message <msg>] [--expect-head <sha>] [--expect-ref <ref>] [--strict-lfs] [--lfs-threshold <bytes>] [--lfs-ext <ext>]... [--json] [--project <id> --budget-cap-millionths <n>]
  vf save [--repo <dir>] --plan <file.json> [--message <msg>] [--request-id <uuid>] [--json] [--project <id> --budget-cap-millionths <n>]
  vf releases [--repo <dir>] [--mermaid|--json]
  vf release [--repo <dir>] --sha <sha> --tag <tag> [-m|--message <msg>] [--json]
  vf skill path [--json]
  vf --help
  vf --version

When --repo is omitted, it defaults to the current directory, which must be the Git worktree root (doctor accepts any directory).
`;

function die(message: string, code: number): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function parseServeArgs(args: string[]): {
  repo: string;
  port: number;
  publicOrigins: string[];
  readOnly: boolean;
} {
  let repo: string | undefined;
  let port = 0;
  let readOnly = false;
  const publicOriginSet = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--repo' && i + 1 < args.length) {
      const raw = args[++i]!;
      assertRepoValue(raw, 'serve');
      repo = raw;
    } else if (arg === '--port' && i + 1 < args.length) {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        die('Invalid --port value.', EXIT_CODE.VALIDATION);
      }
      port = n;
    } else if (arg === '--public-origin' && i + 1 < args.length) {
      const raw = args[++i]!;
      let parsed: { origin: string };
      try {
        parsed = parsePublicOrigin(raw);
      } catch (err) {
        die(err instanceof Error ? err.message : String(err), EXIT_CODE.VALIDATION);
      }
      publicOriginSet.add(parsed.origin);
      if (publicOriginSet.size > MAX_PUBLIC_ORIGINS) {
        die(`INVALID_PUBLIC_ORIGIN: At most ${MAX_PUBLIC_ORIGINS} --public-origin values are allowed.`, EXIT_CODE.VALIDATION);
      }
    } else if (arg === '--read-only') {
      readOnly = true;
    } else {
      die(`Unknown flag for serve: ${arg}`, EXIT_CODE.VALIDATION);
    }
  }
  if (repo === '') {
    die('Missing required --repo <dir>.', EXIT_CODE.VALIDATION);
  }
  const resolvedRepo = repo === undefined ? resolveImplicitWorktreeRoot('serve') : path.resolve(repo);
  return {
    repo: resolvedRepo,
    port,
    publicOrigins: [...publicOriginSet],
    readOnly,
  };
}

function parseSaveArgs(args: string[]): {
  repo: string;
  message: string;
  paths: string[];
  planFile?: string;
  requestId?: string;
  json: boolean;
  projectId?: string;
  budgetCapMillionths?: number;
  expectHead?: string;
  expectRef?: string;
  strictLfs: boolean;
  lfsThreshold?: number;
  lfsExtensions?: string[];
} {
  let repo: string | undefined;
  let message = 'snapshot';
  let json = false;
  let strictLfs = false;
  let lfsThreshold: number | undefined;
  const lfsExtSet = new Set<string>();
  let planFile: string | undefined;
  let requestId: string | undefined;
  let projectId: string | undefined;
  let budgetCapMillionths: number | undefined;
  let expectHead: string | undefined;
  let expectRef: string | undefined;
  const paths: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      paths.push(...args.slice(i + 1));
      break;
    }
    if (arg === '--json') {
      json = true;
    } else if (arg === '--strict-lfs') {
      strictLfs = true;
    } else if (arg === '--lfs-threshold' && i + 1 < args.length) {
      try {
        lfsThreshold = parseLfsThreshold(args[++i]!);
      } catch (err) {
        die(err instanceof Error ? err.message : String(err), EXIT_CODE.VALIDATION);
      }
    } else if (arg === '--lfs-ext' && i + 1 < args.length) {
      try {
        lfsExtSet.add(normalizeLfsExt(args[++i]!));
      } catch (err) {
        die(err instanceof Error ? err.message : String(err), EXIT_CODE.VALIDATION);
      }
    } else if (arg === '--repo' && i + 1 < args.length) {
      const raw = args[++i]!;
      assertRepoValue(raw, 'save');
      repo = raw;
    } else if ((arg === '-m' || arg === '--message') && i + 1 < args.length) {
      message = args[++i]!;
    } else if (arg === '--plan' && i + 1 < args.length) {
      planFile = args[++i]!;
    } else if (arg === '--request-id' && i + 1 < args.length) {
      requestId = args[++i]!;
    } else if (arg === '--expect-head' && i + 1 < args.length) {
      const raw = args[++i]!.toLowerCase();
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(raw)) {
        die('Invalid --expect-head value.', EXIT_CODE.VALIDATION);
      }
      expectHead = raw;
    } else if (arg === '--expect-ref' && i + 1 < args.length) {
      const raw = args[++i]!;
      if (raw !== 'HEAD' && !raw.startsWith('refs/heads/')) {
        die('Invalid --expect-ref value.', EXIT_CODE.VALIDATION);
      }
      expectRef = raw;
    } else if (arg === '--paths' && i + 1 < args.length) {
      while (i + 1 < args.length && !args[i + 1]!.startsWith('-')) {
        const raw = args[++i]!;
        for (const p of raw.split(',')) {
          if (p) paths.push(p);
        }
      }
    } else if (arg === '--project' && i + 1 < args.length) {
      projectId = args[++i]!;
    } else if (arg === '--budget-cap-millionths' && i + 1 < args.length) {
      const raw = args[++i]!;
      if (!/^\d+$/.test(raw)) {
        die('Invalid --budget-cap-millionths value.', EXIT_CODE.VALIDATION);
      }
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 0) {
        die('Invalid --budget-cap-millionths value.', EXIT_CODE.VALIDATION);
      }
      budgetCapMillionths = n;
    } else {
      die(`Unknown flag for save: ${arg}`, EXIT_CODE.VALIDATION);
    }
  }

  if (planFile && paths.length > 0) {
    die('--plan and --paths are mutually exclusive.', EXIT_CODE.VALIDATION);
  }
  if (planFile && (expectHead !== undefined || expectRef !== undefined)) {
    die('--expect-head and --expect-ref cannot be used with --plan.', EXIT_CODE.VALIDATION);
  }
  if (planFile && (strictLfs || lfsThreshold !== undefined || lfsExtSet.size > 0)) {
    die('--strict-lfs, --lfs-threshold, and --lfs-ext cannot be used with --plan.', EXIT_CODE.VALIDATION);
  }
  if (!planFile && paths.length === 0) {
    die('Missing required --paths <paths> or --plan <file>.', EXIT_CODE.VALIDATION);
  }
  if (repo === '') {
    die('Missing required --repo <dir>.', EXIT_CODE.VALIDATION);
  }
  const resolvedRepo = repo === undefined ? resolveImplicitWorktreeRoot('save') : path.resolve(repo);
  return {
    repo: resolvedRepo,
    message,
    paths,
    ...(planFile !== undefined ? { planFile: path.resolve(planFile) } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    json,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(budgetCapMillionths !== undefined ? { budgetCapMillionths } : {}),
    ...(expectHead !== undefined ? { expectHead } : {}),
    ...(expectRef !== undefined ? { expectRef } : {}),
    strictLfs,
    ...(lfsThreshold !== undefined ? { lfsThreshold } : {}),
    ...(lfsExtSet.size > 0 ? { lfsExtensions: [...lfsExtSet] } : {}),
  };
}

function parseReleasesArgs(args: string[]): {
  repo: string;
  format: 'mermaid' | 'json';
} {
  let repo: string | undefined;
  let mermaid = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--repo' && i + 1 < args.length) {
      const raw = args[++i]!;
      assertRepoValue(raw, 'releases');
      repo = raw;
    } else if (arg === '--mermaid') {
      mermaid = true;
    } else if (arg === '--json') {
      json = true;
    } else {
      die(`Unknown flag for releases: ${arg}`, EXIT_CODE.VALIDATION);
    }
  }
  if (mermaid && json) {
    die('--mermaid and --json are mutually exclusive.', EXIT_CODE.VALIDATION);
  }
  if (repo === '') {
    die('Missing required --repo <dir>.', EXIT_CODE.VALIDATION);
  }
  const resolvedRepo = repo === undefined ? resolveImplicitWorktreeRoot('releases') : path.resolve(repo);
  return { repo: resolvedRepo, format: json ? 'json' : 'mermaid' };
}

function parseReleaseArgs(args: string[]): {
  repo: string;
  sha: string;
  tag: string;
  message?: string;
  json: boolean;
} {
  let repo: string | undefined;
  let shaRaw = '';
  let tag = '';
  let message: string | undefined;
  let messageSet = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--repo' && i + 1 < args.length) {
      const raw = args[++i]!;
      assertRepoValue(raw, 'release');
      repo = raw;
    } else if (arg === '--sha' && i + 1 < args.length) {
      shaRaw = args[++i]!;
    } else if (arg === '--tag' && i + 1 < args.length) {
      tag = args[++i]!;
    } else if ((arg === '-m' || arg === '--message') && i + 1 < args.length) {
      message = args[++i]!;
      messageSet = true;
    } else {
      die(`INVALID_REQUEST: Unknown flag for release: ${arg}`, EXIT_CODE.VALIDATION);
    }
  }
  if (repo === '') {
    die('INVALID_REQUEST: Missing required --repo <dir>.', EXIT_CODE.VALIDATION);
  }
  if (!shaRaw) {
    die('INVALID_COMMIT: Missing required --sha <sha>.', EXIT_CODE.VALIDATION);
  }
  const sha = normalizeCommitSha(shaRaw);
  if (!sha) {
    die(`INVALID_COMMIT: Invalid commit SHA: ${shaRaw}`, EXIT_CODE.VALIDATION);
  }
  if (!tag) {
    die('INVALID_REQUEST: Missing required --tag <tag>.', EXIT_CODE.VALIDATION);
  }
  if (messageSet && (message ?? '').trim() === '') {
    die('INVALID_REQUEST: Release message must not be empty.', EXIT_CODE.VALIDATION);
  }
  const resolvedRepo = repo === undefined ? resolveImplicitWorktreeRoot('release') : path.resolve(repo);
  return {
    repo: resolvedRepo,
    sha,
    tag,
    ...(messageSet ? { message } : {}),
    json,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (args[0] === '--version' || args[0] === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const cmd = args[0]!;
  const rest = args.slice(1);

  if (cmd === 'init') {
    const opts = parseInitArgs(rest);
    const report = await applyInit(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      process.stdout.write(renderHumanReport(report));
    }
    if (report.blockers.length > 0) {
      process.exit(EXIT_CODE.BLOCKED);
    }
    return;
  }

  if (cmd === 'serve') {
    const parsed = parseServeArgs(rest);
    let accessToken: string | undefined;
    try {
      accessToken = loadAccessToken(process.env, parsed.publicOrigins.length > 0);
    } catch (err) {
      delete process.env.VF_ACCESS_TOKEN;
      die(err instanceof Error ? err.message : String(err), EXIT_CODE.VALIDATION);
    }
    delete process.env.VF_ACCESS_TOKEN;
    const handle = await startServer(parsed.repo, {
      port: parsed.port,
      publicOrigins: parsed.publicOrigins,
      ...(accessToken !== undefined ? { accessToken } : {}),
      readOnly: parsed.readOnly,
    });
    process.stdout.write(`${handle.url}\n`);
    await new Promise(() => {});
    return;
  }

  if (cmd === 'save') {
    const parsed = parseSaveArgs(rest);
    const result = parsed.planFile
      ? await (() => {
          const raw = JSON.parse(fs.readFileSync(parsed.planFile!, 'utf8')) as Record<string, unknown>;
          if (!raw.requestId) raw.requestId = parsed.requestId ?? randomUUID();
          if (parsed.message && !raw.message) raw.message = parsed.message;
          const req = validateSaveCommitRequest(raw);
          return saveCartPlan(parsed.repo, {
            ...req,
            ...(parsed.projectId !== undefined ? { projectId: parsed.projectId } : {}),
            ...(parsed.budgetCapMillionths !== undefined
              ? { budgetCapMillionths: parsed.budgetCapMillionths }
              : {}),
          });
        })()
      : await saveSnapshot(parsed.repo, parsed);
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else if (result.status === 'no_change') {
      process.stdout.write('NO_CHANGE\n');
    } else {
      process.stdout.write(`${result.sha ?? ''}\n`);
      if (result.createdBranch) {
        process.stderr.write(`Created branch ${result.createdBranch}\n`);
      }
      if (result.syncStatus) {
        process.stderr.write(`SYNC_STATUS: ${result.syncStatus}\n`);
      }
      if (result.warnings) {
        for (const w of result.warnings) {
          process.stderr.write(`${w.code}: ${w.path} (${w.reason}). ${w.hint}\n`);
        }
      }
      if (result.warning) {
        process.stderr.write(`${result.warning}: ${result.hint ?? ''}\n`);
      }
    }
    return;
  }

  if (cmd === 'releases') {
    const parsed = parseReleasesArgs(rest);
    const graph = buildReleaseGraph(parsed.repo);
    for (const d of graph.diagnostics) {
      const kv = Object.entries(d)
        .filter(([k]) => k !== 'code')
        .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join(' ');
      process.stderr.write(kv ? `${d.code} ${kv}\n` : `${d.code}\n`);
    }
    if (parsed.format === 'json') {
      process.stdout.write(`${JSON.stringify(graph)}\n`);
    } else if (graph.nodes.length > 0 || graph.diagnostics.every((d) => d.code !== 'TAG_LIGHTWEIGHT')) {
      process.stdout.write(toMermaidReleaseGraph(graph));
    }
    return;
  }

  if (cmd === 'release') {
    const parsed = parseReleaseArgs(rest);
    const hint = `Interrupted: tag ${parsed.tag} may already exist. Verify with "git -C ${parsed.repo} tag -l ${parsed.tag}" before retrying.`;
    const onSigint = (): void => {
      process.stderr.write(`${hint}\n`);
      process.exit(130);
    };
    process.once('SIGINT', onSigint);
    try {
      const workspaceId = computeWorkspaceId(parsed.repo);
      const result = await createReleaseTag(parsed.repo, {
        workspaceId,
        sha: parsed.sha,
        tag: parsed.tag,
        ...(parsed.message !== undefined ? { message: parsed.message } : {}),
      });
      if (parsed.json) {
        process.stdout.write(`${JSON.stringify(result)}\n`);
      } else {
        process.stdout.write(`${result.tag}\n`);
      }
      return;
    } catch (err) {
      if (err instanceof VideoFlowError) {
        if (parsed.json) {
          process.stderr.write(
            `${JSON.stringify({ code: err.code, error: err.message, items: [] })}\n`,
          );
        } else {
          process.stderr.write(`${err.code}: ${err.message}\n`);
        }
        if (err.code === 'RELEASE_FAILED') {
          process.stderr.write(`${hint}\n`);
        }
        process.exit(err.exitCode);
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (parsed.json) {
        process.stderr.write(`${JSON.stringify({ code: 'RELEASE_FAILED', error: msg, items: [] })}\n`);
      } else {
        process.stderr.write(`${msg}\n`);
      }
      process.stderr.write(`${hint}\n`);
      process.exit(EXIT_CODE.GENERIC);
    } finally {
      process.removeListener('SIGINT', onSigint);
    }
  }

  if (cmd === 'doctor') {
    let repo: string | undefined;
    let json = false;
    let lfsThreshold: number | undefined;
    const lfsExtSet = new Set<string>();
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === '--repo' && i + 1 < rest.length) {
        const raw = rest[++i]!;
        assertRepoValue(raw, 'doctor');
        repo = raw;
      } else if (arg === '--json') {
        json = true;
      } else if (arg === '--lfs-threshold' && i + 1 < rest.length) {
        lfsThreshold = parseLfsThreshold(rest[++i]!);
      } else if (arg === '--lfs-ext' && i + 1 < rest.length) {
        lfsExtSet.add(normalizeLfsExt(rest[++i]!));
      } else {
        die(`Unknown flag for doctor: ${arg}`, EXIT_CODE.VALIDATION);
      }
    }
    if (repo === '') {
      die('Missing required --repo <dir>.', EXIT_CODE.VALIDATION);
    }
    const resolvedRepo = repo === undefined ? path.resolve('.') : path.resolve(repo);
    const report = runDoctor({
      repo: resolvedRepo,
      ...(lfsThreshold !== undefined ? { lfsThreshold } : {}),
      ...(lfsExtSet.size > 0 ? { lfsExtensions: [...lfsExtSet] } : {}),
    });
    if (json) {
      process.stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      process.stdout.write(renderDoctorText(report));
    }
    process.exit(doctorExitCode(report));
  }

  if (cmd === 'share') {
    let repo: string | undefined;
    let port = 0;
    let allowWrite = false;
    let json = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === '--repo' && i + 1 < rest.length) {
        const raw = rest[++i]!;
        assertRepoValue(raw, 'share');
        repo = raw;
      } else if (arg === '--port' && i + 1 < rest.length) {
        const n = Number(rest[++i]);
        if (!Number.isInteger(n) || n < 0 || n > 65535) {
          die('Invalid --port value.', EXIT_CODE.VALIDATION);
        }
        port = n;
      } else if (arg === '--allow-write') {
        allowWrite = true;
      } else if (arg === '--json') {
        json = true;
      } else {
        die(`Unknown flag for share: ${arg}`, EXIT_CODE.VALIDATION);
      }
    }
    if (repo === '') {
      die('Missing required --repo <dir>.', EXIT_CODE.VALIDATION);
    }
    const resolvedRepo = repo === undefined ? resolveImplicitWorktreeRoot('share') : path.resolve(repo);
    const code = await runShare({ repo: resolvedRepo, port, allowWrite, json });
    process.exit(code);
  }

  if (cmd === 'skill') {
    const sub = rest[0];
    if (sub !== 'path') {
      die(`Unknown skill subcommand: ${sub ?? '(missing)'}`, EXIT_CODE.VALIDATION);
    }
    const flags = rest.slice(1);
    let json = false;
    for (const flag of flags) {
      if (flag === '--json') {
        json = true;
      } else {
        die(`Unknown flag for skill path: ${flag}`, EXIT_CODE.VALIDATION);
      }
    }
    const skillDir = resolveSkillPath();
    if (json) {
      process.stdout.write(`${JSON.stringify({ path: skillDir, version: VERSION })}\n`);
    } else {
      process.stdout.write(`${skillDir}\n`);
    }
    return;
  }

  die(`Unknown command: ${cmd}`, EXIT_CODE.VALIDATION);
}

main().catch((err: unknown) => {
  if (err instanceof VideoFlowError) {
    process.stderr.write(`${err.message}\n`);
    process.exit(err.exitCode);
  }
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(EXIT_CODE.GENERIC);
});
