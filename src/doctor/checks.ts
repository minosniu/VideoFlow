import fs from 'node:fs';
import path from 'node:path';
import { readFileSample } from '../git/blob-sample.js';
import { DEFAULT_GIT_MAX_BUFFER, gitEnv, runGit, runGitBuffer } from '../git/exec.js';
import {
  classifyCandidate,
  compareRepoPaths,
  isPolicyExcluded,
  makeLfsPolicy,
  SAMPLE_BYTES,
  type LfsPolicy,
} from '../git/lfs-policy.js';
import { lfsAttr, lfsObjectPath, parseLfsPointer } from '../git/lfs.js';
import { listTreeBlobs, readBlobsBatch, type TreeBlob } from '../git/snapshots.js';
import { EXIT_CODE } from '../errors.js';

export type DoctorStatus = 'pass' | 'warn' | 'fail' | 'skip';

export interface DoctorCheckResult {
  id: 'tools' | 'repo' | 'locks' | 'coverage' | 'blobs' | 'objects';
  status: DoctorStatus;
  message: string;
  details: Record<string, unknown>;
}

export interface DoctorSummary {
  pass: number;
  warn: number;
  fail: number;
  skip: number;
}

export interface DoctorReport {
  repo: string;
  checks: DoctorCheckResult[];
  summary: DoctorSummary;
  ok: boolean;
}

export interface DoctorOptions {
  repo: string;
  lfsThreshold?: number;
  lfsExtensions?: string[];
}

export interface DoctorContext {
  repoInput: string;
  toplevel: string;
  gitDir: string;
  commonDir: string;
  headRef: string | null;
  headSha: string | null;
  isLinkedWorktree: boolean;
  isPartialClone: boolean;
  gitVersion: { major: number; minor: number; patch: number; raw: string } | null;
  env: NodeJS.ProcessEnv;
  policy: LfsPolicy;
  blobs: TreeBlob[] | null;
}

const INIT_LOCK_FILE = '.videoflow/init.lock';
const SAFE_GIT_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false'];

export function doctorEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...gitEnv(base),
    GIT_NO_LAZY_FETCH: '1',
  };
}

export function doctorExitCode(report: DoctorReport): number {
  return report.ok ? 0 : EXIT_CODE.BLOCKED;
}

function runDoctorGit(args: string[], cwd: string, env: NodeJS.ProcessEnv, allowFail = false) {
  return runGit([...SAFE_GIT_ARGS, ...args], { cwd, env, allowFail });
}

function runDoctorGitBuffer(args: string[], cwd: string, env: NodeJS.ProcessEnv, allowFail = false) {
  return runGitBuffer([...SAFE_GIT_ARGS, ...args], {
    cwd,
    env,
    allowFail,
    maxBuffer: DEFAULT_GIT_MAX_BUFFER,
  });
}

export function parseGitVersion(raw: string): { major: number; minor: number; patch: number; raw: string } | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: m[3] ? Number(m[3]) : 0,
    raw: raw.trim(),
  };
}

function isVersionAtLeast(
  v: { major: number; minor: number; patch: number } | null,
  major: number,
  minor: number,
): boolean {
  if (!v) return false;
  return v.major > major || (v.major === major && v.minor >= minor);
}

export function checkTools(cwd: string, env: NodeJS.ProcessEnv): {
  result: DoctorCheckResult;
  gitVersion: { major: number; minor: number; patch: number; raw: string } | null;
  gitMissing: boolean;
} {
  let gitRes;
  try {
    gitRes = runDoctorGit(['--version'], cwd, env, true);
  } catch {
    return {
      result: {
        id: 'tools',
        status: 'fail',
        message: 'git executable not found. Install Git >= 2.40.',
        details: { git: null, gitLfs: null, action: 'Install Git >= 2.40 and retry.' },
      },
      gitVersion: null,
      gitMissing: true,
    };
  }
  if (gitRes.status !== 0) {
    return {
      result: {
        id: 'tools',
        status: 'fail',
        message: 'git --version failed. Install Git >= 2.40.',
        details: { git: null, gitLfs: null, action: 'Install Git >= 2.40 and retry.' },
      },
      gitVersion: null,
      gitMissing: true,
    };
  }
  const gitVersion = parseGitVersion(gitRes.stdout);
  const gitOk = isVersionAtLeast(gitVersion, 2, 40);

  let lfsRaw: string | null = null;
  let lfsOk = false;
  try {
    const lfsRes = runDoctorGit(['lfs', 'version'], cwd, env, true);
    if (lfsRes.status === 0 && lfsRes.stdout.trim()) {
      lfsRaw = lfsRes.stdout.trim();
      lfsOk = true;
    }
  } catch {
    lfsOk = false;
  }

  if (!gitOk) {
    return {
      result: {
        id: 'tools',
        status: 'fail',
        message: `Git ${gitVersion?.raw ?? 'unknown'} is older than required 2.40.`,
        details: {
          git: gitVersion?.raw ?? null,
          gitLfs: lfsRaw,
          action: 'Upgrade Git to >= 2.40.',
        },
      },
      gitVersion,
      gitMissing: false,
    };
  }

  if (!lfsOk) {
    return {
      result: {
        id: 'tools',
        status: 'fail',
        message: 'git-lfs is not installed or unavailable.',
        details: {
          git: gitVersion?.raw ?? null,
          gitLfs: null,
          action: 'Install git-lfs (e.g. brew install git-lfs) and run git lfs install.',
        },
      },
      gitVersion,
      gitMissing: false,
    };
  }

  return {
    result: {
      id: 'tools',
      status: 'pass',
      message: `Tools ready (${gitVersion?.raw ?? 'git'}, ${lfsRaw ?? 'git-lfs'}).`,
      details: { git: gitVersion?.raw ?? null, gitLfs: lfsRaw },
    },
    gitVersion,
    gitMissing: false,
  };
}

function detectPartialClone(toplevel: string, commonDir: string, env: NodeJS.ProcessEnv): boolean {
  const keys = ['extensions.partialClone'];
  for (const key of keys) {
    const res = runDoctorGit(['config', '--get', key], toplevel, env, true);
    if (res.status === 0 && res.stdout.trim().length > 0) return true;
  }
  const rx = runDoctorGit(['config', '--get-regexp', '^remote\\..*\\.(promisor|partialclonefilter)$'], toplevel, env, true);
  if (rx.status === 0 && rx.stdout.trim().length > 0) return true;

  const packDir = path.join(commonDir, 'objects', 'pack');
  try {
    const entries = fs.readdirSync(packDir);
    if (entries.some((name) => name.endsWith('.promisor'))) return true;
  } catch {
    // Ignore missing pack dir
  }
  return false;
}

export function checkRepo(
  repoInput: string,
  env: NodeJS.ProcessEnv,
): {
  result: DoctorCheckResult;
  info: Omit<DoctorContext, 'gitVersion' | 'env' | 'policy' | 'blobs'> | null;
} {
  const resolvedInput = path.resolve(repoInput);
  const rev = runDoctorGit(
    ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
    resolvedInput,
    env,
    true,
  );
  if (rev.status !== 0) {
    return {
      result: {
        id: 'repo',
        status: 'fail',
        message: 'Target path is not a Git working tree.',
        details: { repo: resolvedInput, action: 'Pass a valid Git working tree via --repo <dir>.' },
      },
      info: null,
    };
  }
  const lines = rev.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) {
    return {
      result: {
        id: 'repo',
        status: 'fail',
        message: 'Target path is a bare repository or returned incomplete rev-parse output.',
        details: { repo: resolvedInput, action: 'Use a non-bare Git working tree.' },
      },
      info: null,
    };
  }
  const toplevel = lines[0]!;
  const gitDir = lines[1]!;
  const rawCommon = lines[2]!;
  const commonDir = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(toplevel, rawCommon);
  const isLinkedWorktree = path.resolve(gitDir) !== path.resolve(commonDir);

  const sym = runDoctorGit(['symbolic-ref', '-q', 'HEAD'], toplevel, env, true);
  const headRef = sym.status === 0 && sym.stdout.trim() ? sym.stdout.trim() : null;

  const headRes = runDoctorGit(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], toplevel, env, true);
  const headSha = headRes.status === 0 && headRes.stdout.trim() ? headRes.stdout.trim() : null;

  const isPartialClone = detectPartialClone(toplevel, commonDir, env);

  return {
    result: {
      id: 'repo',
      status: 'pass',
      message: headSha
        ? `Repository ready at ${headSha.slice(0, 7)}${headRef ? ` (${headRef})` : ''}.`
        : 'Repository ready on an unborn branch.',
      details: {
        toplevel,
        gitDir,
        commonDir,
        headRef,
        headSha,
        isLinkedWorktree,
        isPartialClone,
      },
    },
    info: {
      repoInput: resolvedInput,
      toplevel,
      gitDir,
      commonDir,
      headRef,
      headSha,
      isLinkedWorktree,
      isPartialClone,
    },
  };
}

export function checkLocks(ctx: DoctorContext): DoctorCheckResult {
  const candidates = [
    path.join(ctx.gitDir, 'index.lock'),
    path.join(ctx.gitDir, 'videoflow-write.lock'),
    path.join(ctx.gitDir, 'videoflow-write.lock.reap'),
    path.join(ctx.toplevel, INIT_LOCK_FILE),
  ];
  const nowMs = Date.now();
  const locks: Array<{ path: string; ageSeconds: number }> = [];
  for (const lockPath of candidates) {
    try {
      const st = fs.lstatSync(lockPath);
      const ageSeconds = Math.max(0, Math.round((nowMs - st.mtimeMs) / 1000));
      locks.push({ path: lockPath, ageSeconds });
    } catch {
      // Lock does not exist
    }
  }
  if (locks.length > 0) {
    return {
      id: 'locks',
      status: 'warn',
      message: `Found ${locks.length} lock file(s). Confirm no other process is running before removing them.`,
      details: {
        locks,
        action: 'Verify no Git or VideoFlow process is active, then remove the lock file manually if appropriate.',
      },
    };
  }
  return {
    id: 'locks',
    status: 'pass',
    message: 'No lock files present.',
    details: { locks: [] },
  };
}

function readBlobSample(
  repoDir: string,
  blobSha: string,
  blobSize: number,
  env: NodeJS.ProcessEnv,
): { sample: Uint8Array; atEof: boolean } | null {
  const res = runDoctorGitBuffer(['cat-file', 'blob', blobSha], repoDir, env, true);
  if (res.status !== 0) return null;
  const n = Math.min(res.stdout.length, SAMPLE_BYTES);
  return {
    sample: res.stdout.subarray(0, n),
    atEof: n >= blobSize || n >= res.stdout.length,
  };
}

export function checkCoverage(ctx: DoctorContext): DoctorCheckResult {
  const findings: Array<{ source: 'commit' | 'worktree'; path: string; reason: string }> = [];
  const partialUnsafe = ctx.isPartialClone && !isVersionAtLeast(ctx.gitVersion, 2, 44);

  if (ctx.headSha && partialUnsafe) {
    return {
      id: 'coverage',
      status: 'fail',
      message: 'PARTIAL_CLONE_UNSAFE: Git >= 2.44 is required to inspect partial clones without lazy fetch.',
      details: {
        reason: 'PARTIAL_CLONE_UNSAFE',
        findings: [],
        action: 'Upgrade Git to >= 2.44 before running doctor on a partial clone.',
      },
    };
  }

  if (ctx.headSha && ctx.blobs) {
    const commitBlobs = ctx.blobs.filter((b) => b.mode === '100644' || b.mode === '100755');
    const attrs = lfsAttr(
      ctx.toplevel,
      commitBlobs.map((b) => b.path),
      ctx.headSha,
      ctx.env,
    );
    for (const blob of commitBlobs) {
      if (isPolicyExcluded(blob.path)) continue;
      if (attrs.get(blob.path) === true) continue;
      const sampleInfo = readBlobSample(ctx.toplevel, blob.blobSha, blob.blobSize, ctx.env);
      if (!sampleInfo) continue;
      const reason = classifyCandidate(
        blob.path,
        blob.blobSize,
        sampleInfo.sample,
        sampleInfo.atEof,
        ctx.policy,
      );
      if (reason) {
        findings.push({ source: 'commit', path: blob.path, reason });
      }
    }
  }

  const lsRes = runDoctorGitBuffer(
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate'],
    ctx.toplevel,
    ctx.env,
    true,
  );
  if (lsRes.status === 0) {
    const worktreePaths = lsRes.stdout
      .toString('utf8')
      .split('\0')
      .filter((p) => p.length > 0 && !isPolicyExcluded(p));
    const attrs = worktreePaths.length > 0 ? lfsAttr(ctx.toplevel, worktreePaths, undefined, ctx.env) : new Map<string, boolean>();
    for (const relPath of worktreePaths) {
      if (attrs.get(relPath) === true) continue;
      const absPath = path.join(ctx.toplevel, relPath);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(absPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      let sampleInfo: { sample: Uint8Array; atEof: boolean };
      try {
        sampleInfo = readFileSample(absPath, SAMPLE_BYTES);
      } catch {
        continue;
      }
      const reason = classifyCandidate(relPath, st.size, sampleInfo.sample, sampleInfo.atEof, ctx.policy);
      if (reason) {
        findings.push({ source: 'worktree', path: relPath, reason });
      }
    }
  }

  findings.sort((a, b) => compareRepoPaths(a.path, b.path) || a.source.localeCompare(b.source));

  if (findings.length > 0) {
    return {
      id: 'coverage',
      status: 'warn',
      message: `Found ${findings.length} file(s) matching LFS policy without filter=lfs attribute.`,
      details: {
        findings,
        action: 'Track matching patterns in .gitattributes with filter=lfs or run vf init --dry-run.',
      },
    };
  }

  return {
    id: 'coverage',
    status: 'pass',
    message: 'All policy-matching files are covered by filter=lfs.',
    details: { findings: [] },
  };
}

export function checkBlobsAndObjects(ctx: DoctorContext): {
  blobs: DoctorCheckResult;
  objects: DoctorCheckResult;
} {
  if (!ctx.headSha) {
    return {
      blobs: {
        id: 'blobs',
        status: 'skip',
        message: 'Skipped on unborn branch.',
        details: { reason: 'UNBORN' },
      },
      objects: {
        id: 'objects',
        status: 'skip',
        message: 'Skipped on unborn branch.',
        details: { reason: 'UNBORN' },
      },
    };
  }

  if (ctx.isPartialClone && !isVersionAtLeast(ctx.gitVersion, 2, 44)) {
    const partialMsg = 'PARTIAL_CLONE_UNSAFE: Git >= 2.44 is required to inspect partial clones without lazy fetch.';
    return {
      blobs: {
        id: 'blobs',
        status: 'fail',
        message: partialMsg,
        details: { reason: 'PARTIAL_CLONE_UNSAFE', action: 'Upgrade Git to >= 2.44.' },
      },
      objects: {
        id: 'objects',
        status: 'fail',
        message: partialMsg,
        details: { reason: 'PARTIAL_CLONE_UNSAFE', action: 'Upgrade Git to >= 2.44.' },
      },
    };
  }

  const treeBlobs = ctx.blobs ?? [];
  const attrs = lfsAttr(
    ctx.toplevel,
    treeBlobs.map((b) => b.path),
    ctx.headSha,
    ctx.env,
  );
  const pointerCandidates = treeBlobs.filter((b) => b.blobSize >= 1 && b.blobSize <= 1024);
  const contents = readBlobsBatch(
    ctx.toplevel,
    pointerCandidates.map((b) => b.blobSha),
    ctx.env,
  );

  const blobFindings: Array<{ path: string; reason: 'INVALID_POINTER' | 'BLOB_UNREADABLE' | 'RAW_BLOB'; size: number }> = [];
  const pointersByOid = new Map<string, { size: number; paths: string[]; conflict: boolean }>();

  for (const blob of treeBlobs) {
    const isLfs = !blob.path.startsWith('.videoflow/') && attrs.get(blob.path) === true;
    if (blob.blobSize === 0 && isLfs) {
      // Planner decision: 0-byte blob under filter=lfs is not a finding.
      continue;
    }
    if (blob.blobSize >= 1 && blob.blobSize <= 1024) {
      const content = contents.get(blob.blobSha);
      if (content === undefined) {
        if (isLfs) {
          blobFindings.push({ path: blob.path, reason: 'BLOB_UNREADABLE', size: blob.blobSize });
        }
        continue;
      }
      const ptr = parseLfsPointer(content);
      if (ptr) {
        const existing = pointersByOid.get(ptr.oid);
        if (!existing) {
          pointersByOid.set(ptr.oid, { size: ptr.size, paths: [blob.path], conflict: false });
        } else {
          existing.paths.push(blob.path);
          if (existing.size !== ptr.size) existing.conflict = true;
        }
        continue;
      }
      if (isLfs) {
        blobFindings.push({ path: blob.path, reason: 'INVALID_POINTER', size: blob.blobSize });
      }
      continue;
    }
    if (isLfs && blob.blobSize > 1024) {
      blobFindings.push({ path: blob.path, reason: 'INVALID_POINTER', size: blob.blobSize });
      continue;
    }
    if (blob.blobSize > ctx.policy.threshold) {
      blobFindings.push({ path: blob.path, reason: 'RAW_BLOB', size: blob.blobSize });
    }
  }

  blobFindings.sort((a, b) => compareRepoPaths(a.path, b.path));
  const hasBlobFail = blobFindings.some((f) => f.reason === 'INVALID_POINTER' || f.reason === 'BLOB_UNREADABLE');
  const blobsResult: DoctorCheckResult =
    blobFindings.length === 0
      ? {
          id: 'blobs',
          status: 'pass',
          message: 'All committed blobs look healthy.',
          details: { findings: [] },
        }
      : {
          id: 'blobs',
          status: hasBlobFail ? 'fail' : 'warn',
          message: hasBlobFail
            ? `Found ${blobFindings.length} blob finding(s), including invalid or unreadable LFS pointers.`
            : `Found ${blobFindings.length} large raw blob(s) committed without LFS.`,
          details: {
            findings: blobFindings,
            action: hasBlobFail
              ? 'Repair or re-commit invalid LFS pointer files.'
              : 'Migrate large raw blobs to Git LFS or adjust --lfs-threshold.',
          },
        };

  const storageRes = runDoctorGit(['config', '--get', 'lfs.storage'], ctx.toplevel, ctx.env, true);
  if (storageRes.status === 0 && storageRes.stdout.trim().length > 0) {
    return {
      blobs: blobsResult,
      objects: {
        id: 'objects',
        status: 'fail',
        message: 'LFS_STORAGE_UNSUPPORTED: custom lfs.storage is not supported by vf doctor.',
        details: {
          reason: 'LFS_STORAGE_UNSUPPORTED',
          lfsStorage: storageRes.stdout.trim(),
          action: 'Inspect objects with git lfs directly when lfs.storage is configured.',
        },
      },
    };
  }

  let missingCount = 0;
  let missingBytes = 0;
  const missingPaths: string[] = [];
  const sizeConflicts: Array<{ oid: string; paths: string[] }> = [];
  const corruptObjects: Array<{ oid: string; reason: 'NOT_REGULAR_FILE' | 'SIZE_MISMATCH'; expectedSize: number; actualSize?: number; paths: string[] }> = [];

  for (const [oid, info] of pointersByOid.entries()) {
    if (info.conflict) {
      sizeConflicts.push({ oid, paths: [...info.paths].sort(compareRepoPaths) });
    }
    const objPath = lfsObjectPath(ctx.toplevel, oid, ctx.env, ctx.commonDir);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(objPath);
    } catch {
      missingCount += 1;
      missingBytes += info.size;
      missingPaths.push(...info.paths);
      continue;
    }
    if (!st.isFile()) {
      corruptObjects.push({
        oid,
        reason: 'NOT_REGULAR_FILE',
        expectedSize: info.size,
        paths: [...info.paths].sort(compareRepoPaths),
      });
      continue;
    }
    if (st.size !== info.size) {
      corruptObjects.push({
        oid,
        reason: 'SIZE_MISMATCH',
        expectedSize: info.size,
        actualSize: st.size,
        paths: [...info.paths].sort(compareRepoPaths),
      });
    }
  }

  missingPaths.sort(compareRepoPaths);
  const samples = missingPaths.slice(0, 10);

  if (sizeConflicts.length > 0 || corruptObjects.length > 0) {
    return {
      blobs: blobsResult,
      objects: {
        id: 'objects',
        status: 'fail',
        message: `Object check failed (size verified): ${sizeConflicts.length} size conflict(s), ${corruptObjects.length} bad object(s), ${missingCount} missing.`,
        details: {
          totalOids: pointersByOid.size,
          missingCount,
          missingBytes,
          samples,
          sizeConflicts,
          corruptObjects,
          action: 'Re-fetch or restore bad LFS objects (e.g. git lfs fetch).',
        },
      },
    };
  }

  if (missingCount > 0) {
    return {
      blobs: blobsResult,
      objects: {
        id: 'objects',
        status: 'warn',
        message: `${missingCount} local LFS object(s) missing (${missingBytes} bytes).`,
        details: {
          totalOids: pointersByOid.size,
          missingCount,
          missingBytes,
          samples,
          action: 'Run git lfs pull or git lfs fetch to download missing objects.',
        },
      },
    };
  }

  return {
    blobs: blobsResult,
    objects: {
      id: 'objects',
      status: 'pass',
      message: `All ${pointersByOid.size} LFS object(s) size verified.`,
      details: { totalOids: pointersByOid.size, missingCount: 0, missingBytes: 0, samples: [] },
    },
  };
}

export function loadDoctorTreeBlobs(ctx: DoctorContext): TreeBlob[] | null {
  if (!ctx.headSha) return null;
  if (ctx.isPartialClone && !isVersionAtLeast(ctx.gitVersion, 2, 44)) return null;
  return listTreeBlobs(ctx.toplevel, ctx.headSha, ctx.env);
}
