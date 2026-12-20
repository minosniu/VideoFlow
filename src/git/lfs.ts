import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BlockedError } from '../errors.js';
import { gitStdout, runGit } from './exec.js';

export const LFS_POINTER_HEADER = 'version https://git-lfs.github.com/spec/v1';

export const LFS_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.wav',
  '.mp3',
  '.aac',
  '.m4a',
  '.flac',
  '.ogg',
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
] as const;

export const TEXT_MEDIA_EXTENSIONS = ['.srt', '.vtt', '.ass', '.ssa'] as const;

const SECRET_NAMES = new Set(['.env', '.env.local', '.env.production']);

export function fileExtension(relPath: string): string {
  return path.posix.extname(relPath).toLowerCase();
}

export function isLfsPath(relPath: string): boolean {
  return (LFS_EXTENSIONS as readonly string[]).includes(fileExtension(relPath));
}

export function isTextMediaPath(relPath: string): boolean {
  return (TEXT_MEDIA_EXTENSIONS as readonly string[]).includes(fileExtension(relPath));
}

export function isSecretPath(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  return SECRET_NAMES.has(base) || base.startsWith('.env.');
}

export function isExcludedPath(relPath: string): boolean {
  const parts = relPath.split('/');
  if (parts.some((part) => part === '.git' || part === '__pycache__' || part === '.cache')) {
    return true;
  }
  if (isSecretPath(relPath)) {
    return true;
  }
  if (relPath.endsWith('.lock') || relPath.endsWith('.tmp')) {
    return true;
  }
  return false;
}

export function gitattributesBody(): string {
  const lines: string[] = [
    '# VideoFlow LFS rules are per extension, never per directory.',
  ];
  for (const ext of LFS_EXTENSIONS) {
    const bare = ext.slice(1);
    lines.push(`*.${bare} filter=lfs diff=lfs merge=lfs -text`);
    lines.push(`*.${bare.toUpperCase()} filter=lfs diff=lfs merge=lfs -text`);
  }
  for (const ext of TEXT_MEDIA_EXTENSIONS) {
    const bare = ext.slice(1);
    lines.push(`*.${bare} text`);
    lines.push(`*.${bare.toUpperCase()} text`);
  }
  return `${lines.join('\n')}\n`;
}

export function gitignoreBody(): string {
  return [
    '.env',
    '.env.*',
    '*.pem',
    '*.lock',
    '.cache/',
    '__pycache__/',
    '*.tmp',
    '',
  ].join('\n');
}

export function parseLfsPointer(text: string): { oid: string; bytes: number } | null {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== LFS_POINTER_HEADER) {
    return null;
  }
  let oid = '';
  let bytes = -1;
  for (const line of lines) {
    if (line.startsWith('oid sha256:')) {
      oid = line.slice('oid sha256:'.length).trim();
    }
    if (line.startsWith('size ')) {
      bytes = Number(line.slice('size '.length).trim());
    }
  }
  if (!/^[0-9a-f]{64}$/.test(oid) || !Number.isInteger(bytes) || bytes < 0) {
    return null;
  }
  return { oid, bytes };
}

export function sha256File(filePath: string): { oid: string; bytes: number } {
  const buf = fs.readFileSync(filePath);
  return {
    oid: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
  };
}

export function lfsObjectPath(repoDir: string, oid: string, env?: NodeJS.ProcessEnv): string {
  const common = runGit(['rev-parse', '--git-common-dir'], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  const rawDir = common.status === 0 ? common.stdout.trim() : '';
  const gitCommonDir =
    rawDir === ''
      ? path.join(repoDir, '.git')
      : path.isAbsolute(rawDir)
        ? rawDir
        : path.resolve(repoDir, rawDir);
  return path.join(gitCommonDir, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
}

export function installLocalLfs(repoDir: string, env?: NodeJS.ProcessEnv): void {
  runGit(['lfs', 'install', '--local'], { cwd: repoDir, env });
}

export function readIndexBlob(repoDir: string, relPath: string, env?: NodeJS.ProcessEnv): string {
  return runGit(['show', `:${relPath}`], { cwd: repoDir, env }).stdout;
}

export function verifyLfsPath(
  repoDir: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): { oid: string; bytes: number } {
  const abs = path.join(repoDir, relPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new BlockedError('MISSING_MEDIA', [relPath], `Media file is missing: ${relPath}`);
  }
  const worktree = fs.readFileSync(abs, 'utf8');
  if (parseLfsPointer(worktree) !== null && fs.statSync(abs).size < 200) {
    throw new BlockedError(
      'POINTER_AS_MEDIA',
      [relPath],
      `Worktree file is an LFS pointer, not media: ${relPath}`,
    );
  }
  const digest = sha256File(abs);
  const staged = readIndexBlob(repoDir, relPath, env);
  const pointer = parseLfsPointer(staged);
  if (pointer === null) {
    throw new BlockedError(
      'LFS_POINTER_MISSING',
      [relPath],
      `Staged blob is not an LFS pointer: ${relPath}`,
    );
  }
  if (pointer.oid !== digest.oid || pointer.bytes !== digest.bytes) {
    throw new BlockedError(
      'LFS_DIGEST_MISMATCH',
      [relPath],
      `LFS pointer does not match local bytes: ${relPath}`,
    );
  }
  const objectPath = lfsObjectPath(repoDir, digest.oid);
  if (!fs.existsSync(objectPath)) {
    throw new BlockedError(
      'LFS_OBJECT_MISSING',
      [relPath],
      `Local LFS object is missing for ${relPath}`,
    );
  }
  const objectDigest = sha256File(objectPath);
  if (objectDigest.oid !== digest.oid || objectDigest.bytes !== digest.bytes) {
    throw new BlockedError(
      'LFS_OBJECT_TAMPERED',
      [relPath],
      `Local LFS object does not match ${relPath}`,
    );
  }
  return digest;
}

export function gitBlobId(repoDir: string, relPath: string, env?: NodeJS.ProcessEnv): string {
  return gitStdout(['hash-object', relPath], { cwd: repoDir, env });
}
