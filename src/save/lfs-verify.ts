import fs from 'node:fs';
import path from 'node:path';
import { runGit } from '../git/exec.js';
import { checkObject, hashFile, lfsAttr, lfsObjectPath, parseLfsPointer } from '../git/lfs.js';
import { repoExtension, type CandidateReason } from '../git/lfs-policy.js';
import { listTreeEntries, type TreeEntry } from './git-state.js';

export const MAX_LFS_POINTER_BYTES = 1024;

export async function verifyLfsFilesInTree(
  repoDir: string,
  newTree: string,
  relPaths: string[],
  env?: NodeJS.ProcessEnv,
  opts: { skipWorktreeHash?: ReadonlySet<string> } = {},
): Promise<string[]> {
  const attrs = lfsAttr(repoDir, relPaths, newTree, env);
  const treeEntries = listTreeEntries(repoDir, newTree, relPaths, env);
  const badLfs: string[] = [];
  for (const relPath of relPaths) {
    if (!attrs.get(relPath)) continue;
    const entry = treeEntries.get(relPath);
    if (!entry) continue;
    if (entry.mode !== '100644' && entry.mode !== '100755') continue;
    if (entry.size > MAX_LFS_POINTER_BYTES) {
      badLfs.push(`${relPath}:invalid-pointer`);
      continue;
    }
    const blobRes = runGit(['cat-file', 'blob', entry.oid], {
      cwd: repoDir,
      env,
      allowFail: true,
    });
    if (blobRes.status !== 0) continue;
    const pointer = parseLfsPointer(blobRes.stdout);
    if (!pointer) {
      badLfs.push(`${relPath}:invalid-pointer`);
      continue;
    }
    const skipHash = opts.skipWorktreeHash?.has(relPath) ?? false;
    if (!skipHash) {
      const absPath = path.join(repoDir, relPath);
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
        continue;
      }
      const wtHash = await hashFile(absPath);
      if (pointer.oid !== wtHash.oid || pointer.size !== wtHash.size) {
        badLfs.push(`${relPath}:pointer-mismatch`);
        continue;
      }
    }
    const objStatus = await checkObject(repoDir, pointer.oid, pointer.size, env);
    if (objStatus !== 'ok') {
      badLfs.push(`${relPath}:object-${objStatus}`);
    }
  }
  return badLfs;
}

export function lfsWarningHint(repoDir: string, relPath: string, reason: CandidateReason): string {
  const ext = repoExtension(relPath);
  const pattern = reason === 'extension' && ext !== '' ? `*.${ext}` : relPath;
  return `Run: vf init --repo ${repoDir} --dry-run, or: git lfs track "${pattern}"`;
}

