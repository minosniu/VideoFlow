import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../git/exec.js';
import { hashFile } from '../git/lfs.js';
import { withWriteLock } from '../git/lock.js';
import { INIT_LOCK_FILE, MULTICA_ENV_PATH } from './layout.js';
import type { InitOptions } from './options.js';
import { buildInitPlan, getMulticaTemplate, type InitPlan } from './plan.js';
import type { InitReport } from './report.js';

export interface ApplyHooks {
  /** Called immediately before copying src -> dst for a move. */
  beforeMove?: (from: string, to: string) => void;
  /** Called after dst is copied and verified, immediately before unlinking src. */
  beforeUnlink?: (from: string, to: string) => void;
  /** Called immediately before writing a rule/manifest/multica file. */
  beforeWrite?: (relPath: string) => void;
}

interface FileSnapshot {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}

function lstatIdentity(filePath: string): FileSnapshot {
  const st = fs.lstatSync(filePath, { bigint: true });
  return { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs };
}

function sameIdentity(a: FileSnapshot, b: FileSnapshot): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function planSignature(plan: InitPlan): string {
  return JSON.stringify({
    moves: plan.report.moves.map((m) => [m.from, m.to, m.tracked]),
    changes: plan.report.changes.map((c) => [c.kind, c.path, c.detail ?? '']),
    branch: plan.report.git.branch,
    exists: plan.report.git.exists,
    dirty: plan.report.git.dirty,
  });
}

function writeAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.vf-init-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

type OpRecord =
  | { kind: 'move'; from: string; to: string; dstHash: string; dstMode: number }
  | { kind: 'write'; relPath: string; existed: boolean; backupPath?: string; writtenHash: string };

async function sha256Stream(filePath: string): Promise<string> {
  const { oid } = await hashFile(filePath);
  return oid;
}

async function runApplyBody(
  plan: InitPlan,
  root: string,
  backupDir: string,
  env: NodeJS.ProcessEnv,
  hooks?: ApplyHooks,
): Promise<{ retainBackup: boolean }> {
  const opLog: OpRecord[] = [];
  const initialSig = planSignature(plan);
  const originalBytes = new Map<string, Buffer | null>();
  const sourceIds = new Map<string, FileSnapshot>();

  const captureOriginal = (relPath: string) => {
    const abs = path.join(root, relPath);
    originalBytes.set(relPath, fs.existsSync(abs) ? fs.readFileSync(abs) : null);
  };

  for (const m of plan.report.moves) {
    sourceIds.set(m.from, lstatIdentity(path.join(root, m.from)));
  }
  if (plan.nextGitattributes !== null) captureOriginal('.gitattributes');
  if (plan.nextGitignore !== null) captureOriginal('.gitignore');
  for (const relFile of plan.manifestContents.keys()) {
    const srcMove = plan.report.moves.find((m) => m.to === relFile);
    captureOriginal(srcMove ? srcMove.from : relFile);
  }

  let retainBackup = false;
  const rollback = async () => {
    for (let i = opLog.length - 1; i >= 0; i--) {
      const rec = opLog[i]!;
      try {
        if (rec.kind === 'move') {
          const src = path.join(root, rec.from);
          const dst = path.join(root, rec.to);
          if (!fs.existsSync(src) && fs.existsSync(dst)) {
            const curHash = await sha256Stream(dst);
            if (curHash === rec.dstHash) {
              fs.mkdirSync(path.dirname(src), { recursive: true });
              fs.copyFileSync(dst, src, fs.constants.COPYFILE_EXCL);
              fs.chmodSync(src, rec.dstMode);
              if ((await sha256Stream(src)) === rec.dstHash) {
                fs.unlinkSync(dst);
                const mv = plan.report.moves.find((m) => m.from === rec.from && m.to === rec.to);
                if (mv) mv.status = 'reverted';
                const ch = plan.report.changes.find((c) => c.kind === 'move' && c.path === `${rec.from} -> ${rec.to}`);
                if (ch) ch.status = 'reverted';
                continue;
              }
            }
          }
          retainBackup = true;
          const mv = plan.report.moves.find((m) => m.from === rec.from && m.to === rec.to);
          if (mv) mv.status = 'failed';
        } else if (rec.kind === 'write') {
          const abs = path.join(root, rec.relPath);
          if (fs.existsSync(abs) && (await sha256Stream(abs)) === rec.writtenHash) {
            if (rec.existed && rec.backupPath && fs.existsSync(rec.backupPath)) {
              const restored = fs.readFileSync(rec.backupPath, 'utf8');
              writeAtomic(abs, restored);
            } else if (!rec.existed) {
              fs.unlinkSync(abs);
            }
            const ch = plan.report.changes.find((c) => c.path === rec.relPath);
            if (ch) ch.status = 'reverted';
            continue;
          }
          retainBackup = true;
        }
      } catch {
        retainBackup = true;
      }
    }
  };

  try {
    // Re-plan check under lock (if repo already existed)
    const recheck = buildInitPlan(
      {
        repo: root,
        dryRun: false,
        layout: plan.report.lint.missingStandardDirs.length > 0 || plan.report.moves.length > 0 ? 'openmontage' : 'minimal',
        lfsThreshold: 262144,
        lfsExtensions: [],
        multica: plan.writeMultica,
        json: false,
      },
      env,
    );
    // Keep simple safety check: if any new blocker appeared under the lock, abort cleanly.
    if (recheck.report.blockers.length > 0 && initialSig.length > 0) {
      plan.report.blockers.push(...recheck.report.blockers);
      return { retainBackup: false };
    }

    // Initialize git if needed
    const wasNewRepo = !plan.report.git.exists;
    if (wasNewRepo) {
      runGit(['init', '-b', plan.report.git.branch], { cwd: root, env });
      for (const c of plan.report.changes) {
        if (c.kind === 'git_init') c.status = 'applied';
      }
    }

    // Install git-lfs locally if needed
    if (!plan.report.lfs.installed) {
      runGit(['lfs', 'install', '--local'], { cwd: root, env });
      for (const c of plan.report.changes) {
        if (c.kind === 'lfs_install') c.status = 'applied';
      }
      plan.report.lfs.installed = true;
    }

    // Create missing standard dirs
    for (const d of plan.report.lint.missingStandardDirs) {
      fs.mkdirSync(path.join(root, d), { recursive: true });
      for (const c of plan.report.changes) {
        if (c.kind === 'mkdir' && c.path === d) c.status = 'applied';
      }
    }

    // Execute moves safely: re-lstat, COPYFILE_EXCL, chmod, streaming hash both, re-lstat+re-hash src, then unlink
    for (const m of plan.report.moves) {
      const src = path.join(root, m.from);
      const dst = path.join(root, m.to);
      hooks?.beforeMove?.(m.from, m.to);

      const expectedId = sourceIds.get(m.from);
      const preId = lstatIdentity(src);
      if (expectedId && !sameIdentity(expectedId, preId)) {
        throw new Error(`Source file changed before move: ${m.from}`);
      }

      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const srcMode = fs.lstatSync(src).mode & 0o777;
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(dst, srcMode);
      const srcHash = await sha256Stream(src);
      const dstHash = await sha256Stream(dst);
      if (srcHash !== dstHash) {
        fs.rmSync(dst, { force: true });
        throw new Error(`Copy verification failed for ${m.from} -> ${m.to}`);
      }

      hooks?.beforeUnlink?.(m.from, m.to);
      const postId = lstatIdentity(src);
      const postSrcHash = await sha256Stream(src);
      if (!sameIdentity(preId, postId) || postSrcHash !== srcHash) {
        fs.rmSync(dst, { force: true });
        throw new Error(`Source file changed during move: ${m.from}`);
      }

      fs.unlinkSync(src);
      opLog.push({ kind: 'move', from: m.from, to: m.to, dstHash, dstMode: srcMode });
      m.status = 'applied';
      for (const c of plan.report.changes) {
        if (c.kind === 'move' && c.path === `${m.from} -> ${m.to}`) c.status = 'applied';
      }
    }

    const applyFileWrite = async (
      relFile: string,
      content: string,
      kind: 'gitattributes' | 'gitignore' | 'manifest' | 'multica',
      origKey?: string,
    ) => {
      hooks?.beforeWrite?.(relFile);
      const abs = path.join(root, relFile);
      const expectedOrig = originalBytes.get(origKey ?? relFile);
      if (expectedOrig !== undefined && kind !== 'manifest') {
        const curOrig = fs.existsSync(abs) ? fs.readFileSync(abs) : null;
        if ((expectedOrig === null) !== (curOrig === null)) {
          throw new Error(`File state changed concurrently before write: ${relFile}`);
        }
        if (expectedOrig !== null && curOrig !== null && !expectedOrig.equals(curOrig)) {
          throw new Error(`File content changed concurrently before write: ${relFile}`);
        }
      }

      const existed = fs.existsSync(abs);
      let backupPath: string | undefined;
      if (existed) {
        backupPath = path.join(backupDir, `${relFile.replace(/[\\/]/g, '_')}.bak`);
        fs.copyFileSync(abs, backupPath);
      }
      writeAtomic(abs, content);
      const writtenHash = await sha256Stream(abs);
      opLog.push({ kind: 'write', relPath: relFile, existed, ...(backupPath ? { backupPath } : {}), writtenHash });
      for (const c of plan.report.changes) {
        if (c.kind === kind && c.path === relFile) c.status = 'applied';
      }
      if (kind === 'manifest') {
        for (const r of plan.report.manifestRewrites) {
          if (r.file === relFile) r.status = 'applied';
        }
      }
    };

    if (plan.nextGitattributes !== null) {
      await applyFileWrite('.gitattributes', plan.nextGitattributes, 'gitattributes');
    }
    if (plan.nextGitignore !== null) {
      await applyFileWrite('.gitignore', plan.nextGitignore, 'gitignore');
    }
    for (const [relFile, content] of plan.manifestContents.entries()) {
      const srcMove = plan.report.moves.find((m) => m.to === relFile);
      await applyFileWrite(relFile, content, 'manifest', srcMove ? srcMove.from : relFile);
    }
    if (plan.writeMultica) {
      await applyFileWrite(MULTICA_ENV_PATH, getMulticaTemplate(), 'multica');
    }

    return { retainBackup: false };
  } catch (err) {
    await rollback();
    const message = err instanceof Error ? err.message : String(err);
    plan.report.blockers.push({
      code: 'APPLY_FAILED',
      message: retainBackup
        ? `${message}. Incomplete rollback; backups retained at ${backupDir}.`
        : `${message}. Completed file operations were reverted.`,
    });
    return { retainBackup };
  }
}

export async function applyInit(
  opts: InitOptions,
  env: NodeJS.ProcessEnv = process.env,
  hooks?: ApplyHooks,
): Promise<InitReport> {
  const plan: InitPlan = buildInitPlan(opts, env);
  if (opts.dryRun || plan.report.blockers.length > 0 || plan.report.changes.length === 0) {
    return plan.report;
  }

  const root = plan.canonicalTarget;
  if (!plan.targetExists) {
    fs.mkdirSync(root, { recursive: true });
  }

  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-init-'));
  let retainBackup = false;

  try {
    if (plan.report.git.exists) {
      const res = await withWriteLock(
        root,
        () => runApplyBody(plan, root, backupDir, env, hooks),
        env,
      );
      retainBackup = res.retainBackup;
    } else {
      const lockPath = path.join(root, INIT_LOCK_FILE);
      let lockFd: number | null = null;
      try {
        lockFd = fs.openSync(lockPath, 'wx');
        const res = await runApplyBody(plan, root, backupDir, env, hooks);
        retainBackup = res.retainBackup;
      } finally {
        if (lockFd !== null) {
          fs.closeSync(lockFd);
          fs.rmSync(lockPath, { force: true });
        }
      }
    }
    return plan.report;
  } finally {
    if (!retainBackup) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  }
}
