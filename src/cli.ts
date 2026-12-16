#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VideoFlowError } from './errors.js';
import {
  assertHomeOutsideRepo,
  defaultHomeDir,
  resolveThroughExistingAncestor,
} from './paths.js';

export const VERSION = '0.1.0';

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

Home: $VIDEOFLOW_HOME (default ~/.videoflow).
Home must stay outside the VideoFlow repository.
`;
}

export function runCli(argv: string[], options?: {
  homeDir?: string;
  repoDir?: string;
}): { exitCode: number; stdout: string; stderr: string } {
  const homeDir = options?.homeDir ?? resolveHomeDir();
  const repoDir = options?.repoDir ?? resolveRepoDir();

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

  return { exitCode: 0, stdout: renderHelp(), stderr: '' };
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
  const result = runCli(process.argv.slice(2));
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}
