#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EXIT_CODE, VideoFlowError } from './errors.js';
import { buildReleaseGraph, toMermaidReleaseGraph } from './git/relations.js';
import { saveCartPlan, saveSnapshot } from './save.js';
import { validateSaveCommitRequest } from './save-plan.js';
import { startServer } from './service/server.js';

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
  vf serve --repo <dir> [--port <n>]
  vf save --repo <dir> --paths <paths...> [--message <msg>] [--json] [--project <id> --budget-cap-millionths <n>]
  vf save --repo <dir> --plan <file.json> [--message <msg>] [--request-id <uuid>] [--json] [--project <id> --budget-cap-millionths <n>]
  vf releases --repo <dir> [--mermaid|--json]
  vf --help
  vf --version
`;

function die(message: string, code: number): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function parseServeArgs(args: string[]): { repo: string; port: number } {
  let repo = '';
  let port = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--repo' && i + 1 < args.length) {
      repo = args[++i]!;
    } else if (arg === '--port' && i + 1 < args.length) {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        die('Invalid --port value.', EXIT_CODE.VALIDATION);
      }
      port = n;
    } else {
      die(`Unknown flag for serve: ${arg}`, EXIT_CODE.VALIDATION);
    }
  }
  if (!repo) {
    die('Missing required --repo <dir>.', EXIT_CODE.VALIDATION);
  }
  return { repo: path.resolve(repo), port };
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
} {
  let repo = '';
  let message = 'snapshot';
  let json = false;
  let planFile: string | undefined;
  let requestId: string | undefined;
  let projectId: string | undefined;
  let budgetCapMillionths: number | undefined;
  const paths: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      paths.push(...args.slice(i + 1));
      break;
    }
    if (arg === '--json') {
      json = true;
    } else if (arg === '--repo' && i + 1 < args.length) {
      repo = args[++i]!;
    } else if ((arg === '-m' || arg === '--message') && i + 1 < args.length) {
      message = args[++i]!;
    } else if (arg === '--plan' && i + 1 < args.length) {
      planFile = args[++i]!;
    } else if (arg === '--request-id' && i + 1 < args.length) {
      requestId = args[++i]!;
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

  if (!repo) {
    die('Missing required --repo <dir>.', EXIT_CODE.VALIDATION);
  }
  if (planFile && paths.length > 0) {
    die('--plan and --paths are mutually exclusive.', EXIT_CODE.VALIDATION);
  }
  if (!planFile && paths.length === 0) {
    die('Missing required --paths <paths> or --plan <file>.', EXIT_CODE.VALIDATION);
  }
  return {
    repo: path.resolve(repo),
    message,
    paths,
    ...(planFile !== undefined ? { planFile: path.resolve(planFile) } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    json,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(budgetCapMillionths !== undefined ? { budgetCapMillionths } : {}),
  };
}

function parseReleasesArgs(args: string[]): {
  repo: string;
  format: 'mermaid' | 'json';
} {
  let repo = '';
  let mermaid = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--repo' && i + 1 < args.length) {
      repo = args[++i]!;
    } else if (arg === '--mermaid') {
      mermaid = true;
    } else if (arg === '--json') {
      json = true;
    } else {
      die(`Unknown flag for releases: ${arg}`, EXIT_CODE.VALIDATION);
    }
  }
  if (!repo) {
    die('Missing required --repo <dir>.', EXIT_CODE.VALIDATION);
  }
  if (mermaid && json) {
    die('--mermaid and --json are mutually exclusive.', EXIT_CODE.VALIDATION);
  }
  return { repo: path.resolve(repo), format: json ? 'json' : 'mermaid' };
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

  if (cmd === 'serve') {
    const parsed = parseServeArgs(rest);
    const handle = await startServer(parsed.repo, { port: parsed.port });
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
