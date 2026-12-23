#!/usr/bin/env node
import path from 'node:path';
import { EXIT_CODE, VideoFlowError } from './errors.js';
import { saveSnapshot } from './save.js';
import { startServer } from './service/server.js';

const VERSION = '0.5.8';

const HELP_TEXT = `VideoFlow v${VERSION}

Usage:
  vf serve --repo <dir> [--port <n>]
  vf save --repo <dir> --paths <paths...> [--message <msg>] [--json] [--project <id> --budget-cap-millionths <n>]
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
  json: boolean;
  projectId?: string;
  budgetCapMillionths?: number;
} {
  let repo = '';
  let message = 'snapshot';
  let json = false;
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
  if (paths.length === 0) {
    die('Missing required --paths <paths>.', EXIT_CODE.VALIDATION);
  }
  return {
    repo: path.resolve(repo),
    message,
    paths,
    json,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(budgetCapMillionths !== undefined ? { budgetCapMillionths } : {}),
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

  if (cmd === 'serve') {
    const parsed = parseServeArgs(rest);
    const handle = await startServer(parsed.repo, { port: parsed.port });
    process.stdout.write(`${handle.url}\n`);
    await new Promise(() => {});
    return;
  }

  if (cmd === 'save') {
    const parsed = parseSaveArgs(rest);
    const result = await saveSnapshot(parsed.repo, parsed);
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else if (result.status === 'no_change') {
      process.stdout.write('NO_CHANGE\n');
    } else {
      process.stdout.write(`${result.sha ?? ''}\n`);
      if (result.warning) {
        process.stderr.write(`${result.warning}: ${result.hint ?? ''}\n`);
      }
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
