import { gitStdout, runGit } from '../git/exec.js';

export function getHeadShaNullable(repoDir: string, env?: NodeJS.ProcessEnv): string | null {
  const res = runGit(['rev-parse', '--verify', 'HEAD'], { cwd: repoDir, env, allowFail: true });
  return res.status === 0 ? res.stdout.trim() : null;
}

export function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}


export function readRefNullable(repoDir: string, ref: string, env?: NodeJS.ProcessEnv): { ok: true; sha: string | null } | { ok: false } {
  const cEnv = { ...(env ?? process.env), LC_ALL: 'C' };
  const res = runGit(['show-ref', '--verify', ref], { cwd: repoDir, env: cEnv, allowFail: true });
  if (res.status === 0) {
    const sha = res.stdout.trim().split(/\s+/)[0];
    return sha ? { ok: true, sha } : { ok: false };
  }
  if (res.status === 1 || (res.status === 128 && res.stderr.toLowerCase().includes('not a valid ref'))) {
    return { ok: true, sha: null };
  }
  return { ok: false };
}


export interface TreeEntry {
  mode: string;
  oid: string;
  size: number;
  path: string;
}

export function listTreeEntries(
  repoDir: string,
  tree: string,
  relPaths: string[],
  env?: NodeJS.ProcessEnv,
): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  if (relPaths.length === 0) return entries;
  const out = runGit(['ls-tree', '-r', '-l', '-z', tree, '--', ...relPaths], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  if (out.status !== 0) return entries;
  for (const record of out.stdout.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).trim().split(/\s+/);
    const filePath = record.slice(tab + 1);
    const mode = meta[0] ?? '';
    const type = meta[1] ?? '';
    const oid = meta[2] ?? '';
    const sizeRaw = meta[3] ?? '';
    if (type !== 'blob') continue;
    const size = /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : -1;
    if (size < 0) continue;
    entries.set(filePath, { mode, oid, size, path: filePath });
  }
  return entries;
}

