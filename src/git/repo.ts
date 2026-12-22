import fs from 'node:fs';
import path from 'node:path';
import { GitError } from '../errors.js';
import { gitStdout, runGit } from './exec.js';
import { gitattributesBody, gitignoreBody, installLocalLfs } from './lfs.js';

export interface CommitTrailers {
  [key: string]: string;
}

export function ensureRepo(repoDir: string, env?: NodeJS.ProcessEnv): void {
  fs.mkdirSync(repoDir, { recursive: true });
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    runGit(['init', '-b', 'main'], { cwd: repoDir, env });
  }
}

export function configureLocalIdentity(repoDir: string, env?: NodeJS.ProcessEnv): void {
  const name = runGit(['config', '--local', '--get', 'user.name'], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (name.status !== 0 || name.stdout.trim() === '') {
    runGit(['config', '--local', 'user.name', 'VideoFlow'], { cwd: repoDir, env });
    runGit(['config', '--local', 'user.email', 'videoflow@local.invalid'], {
      cwd: repoDir,
      env,
    });
  }
}

export function writeRepoRules(repoDir: string): void {
  fs.writeFileSync(path.join(repoDir, '.gitattributes'), gitattributesBody(), 'utf8');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), gitignoreBody(), 'utf8');
}

export function prepareRepo(repoDir: string, env?: NodeJS.ProcessEnv): void {
  ensureRepo(repoDir, env);
  configureLocalIdentity(repoDir, env);
  installLocalLfs(repoDir, env);
  writeRepoRules(repoDir);
}

export function headSha(repoDir: string, env?: NodeJS.ProcessEnv): string {
  return gitStdout(['rev-parse', 'HEAD'], { cwd: repoDir, env });
}

export function currentBranch(repoDir: string, env?: NodeJS.ProcessEnv): string {
  return gitStdout(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir, env });
}

export function createBranch(repoDir: string, branch: string, env?: NodeJS.ProcessEnv): void {
  runGit(['checkout', '-b', branch], { cwd: repoDir, env });
}

export function stagePaths(repoDir: string, relPaths: string[], env?: NodeJS.ProcessEnv): void {
  if (relPaths.length === 0) {
    return;
  }
  runGit(['add', '--', ...relPaths], { cwd: repoDir, env });
}

export function formatCommitMessage(subject: string, trailers: CommitTrailers): string {
  const lines = [subject, ''];
  for (const [key, value] of Object.entries(trailers)) {
    if (value !== '') {
      lines.push(`${key}: ${value}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function commitSnapshot(
  repoDir: string,
  subject: string,
  trailers: CommitTrailers,
  env?: NodeJS.ProcessEnv,
): string {
  const message = formatCommitMessage(subject, trailers);
  runGit(['commit', '-m', message], { cwd: repoDir, env });
  return headSha(repoDir, env);
}

export function parseTrailers(message: string): Record<string, string> {
  const parsed = runGit(['interpret-trailers', '--parse'], {
    cwd: process.cwd(),
    env: { ...process.env, GIT_DIR: undefined },
    allowFail: true,
  });
  void parsed;
  const trailers: Record<string, string> = {};
  const lines = message.replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    const match = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(line);
    if (match) {
      trailers[match[1]!] = match[2]!;
    }
  }
  return trailers;
}

export function commitMessage(repoDir: string, sha: string, env?: NodeJS.ProcessEnv): string {
  return runGit(['log', '-1', '--format=%B', sha], { cwd: repoDir, env }).stdout;
}

export function listChangedPaths(repoDir: string, env?: NodeJS.ProcessEnv): string[] {
  const stdout = runGit(['status', '--porcelain=v1', '-uall', '--ignored'], {
    cwd: repoDir,
    env,
  }).stdout;
  const paths: string[] = [];
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue;
    const raw = line.slice(3);
    const renamed = raw.includes(' -> ') ? raw.split(' -> ')[1]! : raw;
    paths.push(renamed.replace(/\\/g, '/'));
  }
  return [...new Set(paths)].sort();
}

export function listTrackedAndUntracked(repoDir: string, env?: NodeJS.ProcessEnv): string[] {
  const stdout = runGit(['ls-files', '-co', '--exclude-standard'], {
    cwd: repoDir,
    env,
  }).stdout;
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

export function isIgnored(repoDir: string, relPath: string, env?: NodeJS.ProcessEnv): boolean {
  const result = runGit(['check-ignore', '-q', '--', relPath], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  return result.status === 0;
}

export function showFileAt(
  repoDir: string,
  sha: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): string {
  return runGit(['show', `${sha}:${relPath}`], { cwd: repoDir, env }).stdout;
}

export function pathExistsAt(
  repoDir: string,
  sha: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  const result = runGit(['cat-file', '-e', `${sha}:${relPath}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  return result.status === 0;
}

export function listTree(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): string[] {
  const stdout = gitStdout(['ls-tree', '-r', '--name-only', sha], { cwd: repoDir, env });
  return stdout === '' ? [] : stdout.split('\n');
}

export function createAnnotatedTag(
  repoDir: string,
  tag: string,
  sha: string,
  body: string,
  env?: NodeJS.ProcessEnv,
): string {
  runGit(['tag', '-a', tag, sha, '-m', body], { cwd: repoDir, env });
  return gitStdout(['rev-parse', tag], { cwd: repoDir, env });
}

export function resolveTagOid(
  repoDir: string,
  tag: string,
  env?: NodeJS.ProcessEnv,
): string | null {
  const exists = runGit(['rev-parse', '-q', '--verify', `refs/tags/${tag}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (exists.status !== 0) {
    return null;
  }
  const oid = exists.stdout.trim();
  return oid ? oid : null;
}

export function readTagObject(
  repoDir: string,
  oid: string,
  expectedTagName?: string,
  env?: NodeJS.ProcessEnv,
): { objectId: string; targetSha: string; tagName: string; body: string } | null {
  const typeRes = runGit(['cat-file', '-t', oid], { cwd: repoDir, env, allowFail: true });
  if (typeRes.status !== 0 || typeRes.stdout.trim() !== 'tag') {
    return null;
  }
  const rawRes = runGit(['cat-file', 'tag', oid], { cwd: repoDir, env, allowFail: true });
  if (rawRes.status !== 0) {
    return null;
  }
  const raw = rawRes.stdout;
  const sepIdx = raw.indexOf('\n\n');
  const headerPart = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
  const body = sepIdx >= 0 ? raw.slice(sepIdx + 2) : '';
  let targetSha = '';
  let targetType = '';
  let tagName = '';
  for (const line of headerPart.split('\n')) {
    if (line.startsWith('object ')) targetSha = line.slice('object '.length).trim();
    else if (line.startsWith('type ')) targetType = line.slice('type '.length).trim();
    else if (line.startsWith('tag ')) tagName = line.slice('tag '.length).trim();
  }
  if (!targetSha || targetType !== 'commit' || !tagName) {
    return null;
  }
  if (expectedTagName !== undefined && tagName !== expectedTagName) {
    return null;
  }
  return { objectId: oid, targetSha, tagName, body };
}

export function readTag(
  repoDir: string,
  tag: string,
  env?: NodeJS.ProcessEnv,
): { objectId: string; targetSha: string; body: string } | null {
  const exists = runGit(['rev-parse', '-q', '--verify', `refs/tags/${tag}`], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (exists.status !== 0) {
    return null;
  }
  const objectId = exists.stdout.trim();
  const targetSha = gitStdout(['rev-parse', `${tag}^{commit}`], { cwd: repoDir, env });
  const body = runGit(['tag', '-l', '--format=%(contents)', tag], {
    cwd: repoDir,
    env,
  }).stdout;
  return { objectId, targetSha, body };
}

export function findCommitIntroducing(
  repoDir: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): string | null {
  const stdout = runGit(['log', '--diff-filter=A', '--format=%H', '--', relPath], {
    cwd: repoDir,
    env,
    allowFail: true,
  }).stdout.trim();
  if (stdout === '') {
    return null;
  }
  const lines = stdout.split('\n');
  return lines[lines.length - 1] ?? null;
}

export function assertCleanIndexExcept(
  repoDir: string,
  allowed: Set<string>,
  env?: NodeJS.ProcessEnv,
): string[] {
  const changed = listChangedPaths(repoDir, env).filter((rel) => !allowed.has(rel));
  return changed;
}

export function cloneRepo(
  sourceDir: string,
  destDir: string,
  env?: NodeJS.ProcessEnv,
): void {
  if (fs.existsSync(destDir) && fs.readdirSync(destDir).length > 0) {
    throw new GitError(`Restore destination is not empty: ${destDir}`);
  }
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  runGit(['clone', '--no-local', sourceDir, destDir], {
    cwd: path.dirname(destDir),
    env,
  });
}

export function lfsPull(repoDir: string, env?: NodeJS.ProcessEnv): void {
  runGit(['lfs', 'pull'], { cwd: repoDir, env });
}

export function listTags(repoDir: string, env?: NodeJS.ProcessEnv): string[] {
  const stdout = gitStdout(['tag', '-l'], { cwd: repoDir, env });
  return stdout === '' ? [] : stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

export function resolveCommitSha(
  repoDir: string,
  ref: string,
  env?: NodeJS.ProcessEnv,
): string {
  return gitStdout(['rev-parse', `${ref}^{commit}`], { cwd: repoDir, env });
}

export function isAncestor(
  repoDir: string,
  ancestor: string,
  descendant: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  const result = runGit(['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  return result.status === 0;
}

export function forEachRef(repoDir: string, env?: NodeJS.ProcessEnv): string {
  return runGit(['for-each-ref'], { cwd: repoDir, env }).stdout;
}

export function worktreeAdd(
  repoDir: string,
  worktreeDir: string,
  branch: string,
  startSha: string,
  env?: NodeJS.ProcessEnv,
): void {
  fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });
  runGit(['worktree', 'add', '-b', branch, worktreeDir, startSha], {
    cwd: repoDir,
    env,
  });
}

export function lfsCheckout(repoDir: string, env?: NodeJS.ProcessEnv): void {
  runGit(['lfs', 'checkout'], { cwd: repoDir, env });
}
