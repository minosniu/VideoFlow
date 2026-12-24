import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runGit } from './exec.js';

const LFS_POINTER_HEADER = 'version https://git-lfs.github.com/spec/v1';

const SECRET_NAMES = new Set(['.env', '.env.local', '.env.production']);

export function isSecretPath(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  return SECRET_NAMES.has(base) || base.startsWith('.env.') || base.endsWith('.pem');
}

export function parseLfsPointer(text: string): { oid: string; size: number } | null {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== LFS_POINTER_HEADER) {
    return null;
  }
  let oid = '';
  let size = -1;
  for (const line of lines) {
    if (line.startsWith('oid sha256:')) {
      oid = line.slice('oid sha256:'.length).trim();
    } else if (line.startsWith('size ')) {
      const raw = line.slice('size '.length).trim();
      size = /^\d+$/.test(raw) ? Number(raw) : -1;
    }
  }
  if (!/^[0-9a-f]{64}$/.test(oid) || !Number.isSafeInteger(size) || size < 0) {
    return null;
  }
  return { oid, size };
}

export async function hashFile(filePath: string): Promise<{ oid: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    const buf = chunk as Buffer;
    hash.update(buf);
    size += buf.length;
  }
  return { oid: hash.digest('hex'), size };
}

export function resolveGitCommonDir(repoDir: string, env?: NodeJS.ProcessEnv): string {
  const common = runGit(['rev-parse', '--git-common-dir'], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  const rawDir = common.status === 0 ? common.stdout.trim() : '';
  return rawDir === ''
    ? path.join(repoDir, '.git')
    : path.isAbsolute(rawDir)
      ? rawDir
      : path.resolve(repoDir, rawDir);
}

export function lfsObjectPath(
  repoDir: string,
  oid: string,
  env?: NodeJS.ProcessEnv,
  commonDir?: string,
): string {
  const gitCommonDir = commonDir ?? resolveGitCommonDir(repoDir, env);
  return path.join(gitCommonDir, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
}

export type ObjectStatus = 'ok' | 'missing' | 'corrupt';

export async function checkObject(
  repoDir: string,
  oid: string,
  expectedSize: number,
  env?: NodeJS.ProcessEnv,
  commonDir?: string,
): Promise<ObjectStatus> {
  const objPath = lfsObjectPath(repoDir, oid, env, commonDir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(objPath);
  } catch {
    return 'missing';
  }
  if (!stat.isFile()) {
    return 'corrupt';
  }
  if (stat.size !== expectedSize) {
    return 'corrupt';
  }
  const actual = await hashFile(objPath);
  if (actual.oid !== oid || actual.size !== expectedSize) {
    return 'corrupt';
  }
  return 'ok';
}

export function lfsAttr(
  repoDir: string,
  paths: string[],
  source?: string,
  env?: NodeJS.ProcessEnv,
): Map<string, boolean> {
  const result = new Map<string, boolean>();
  if (paths.length === 0) {
    return result;
  }
  const args = ['check-attr'];
  if (source) {
    args.push(`--source=${source}`);
  }
  args.push('--stdin', '-z', 'filter');
  const input = paths.map((p) => `${p}\0`).join('');
  const out = runGit(args, { cwd: repoDir, env, input }).stdout;
  const parts = out.split('\0');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const filePath = parts[i] ?? '';
    const value = parts[i + 2] ?? '';
    if (filePath) {
      result.set(filePath, value === 'lfs');
    }
  }
  return result;
}
