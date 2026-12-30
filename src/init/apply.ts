import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../git/exec.js';
import { INIT_LOCK_FILE, MULTICA_ENV_PATH } from './layout.js';
import { buildInitPlan, getMulticaTemplate, type InitPlan } from './plan.js';
import type { InitOptions } from './options.js';
import type { InitReport } from './report.js';

function sha256File(filePath: string): string {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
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

export function applyInit(opts: InitOptions, env: NodeJS.ProcessEnv = process.env): InitReport {
  const plan: InitPlan = buildInitPlan(opts, env);
  if (opts.dryRun || plan.report.blockers.length > 0 || plan.report.changes.length === 0) {
    return plan.report;
  }

  const root = plan.canonicalTarget;
  if (!plan.targetExists) {
    fs.mkdirSync(root, { recursive: true });
  }

  const lockPath = path.join(root, INIT_LOCK_FILE);
  let lockFd: number | null = null;
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-init-'));

  try {
    lockFd = fs.openSync(lockPath, 'wx');

    // Initialize git if needed
    if (!plan.report.git.exists) {
      runGit(['init', '-b', plan.report.git.branch], { cwd: root, env });
      for (const c of plan.report.changes) {
        if (c.kind === 'git_init') c.status = 'applied';
      }
      plan.report.git.exists = true;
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

    // Execute moves safely: COPYFILE_EXCL, chmod, verify hashes, then unlink
    for (const m of plan.report.moves) {
      const src = path.join(root, m.from);
      const dst = path.join(root, m.to);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const srcStat = fs.lstatSync(src);
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(dst, srcStat.mode & 0o777);
      const srcHash = sha256File(src);
      const dstHash = sha256File(dst);
      if (srcHash !== dstHash) {
        fs.rmSync(dst, { force: true });
        throw new Error(`Copy verification failed for ${m.from} -> ${m.to}`);
      }
      fs.unlinkSync(src);
      m.status = 'applied';
      for (const c of plan.report.changes) {
        if (c.kind === 'move' && c.path === `${m.from} -> ${m.to}`) c.status = 'applied';
      }
    }

    // Write .gitattributes
    if (plan.nextGitattributes !== null) {
      const attrPath = path.join(root, '.gitattributes');
      if (fs.existsSync(attrPath)) {
        fs.copyFileSync(attrPath, path.join(backupDir, 'gitattributes.bak'));
      }
      writeAtomic(attrPath, plan.nextGitattributes);
      for (const c of plan.report.changes) {
        if (c.kind === 'gitattributes') c.status = 'applied';
      }
    }

    // Write .gitignore
    if (plan.nextGitignore !== null) {
      const igPath = path.join(root, '.gitignore');
      if (fs.existsSync(igPath)) {
        fs.copyFileSync(igPath, path.join(backupDir, 'gitignore.bak'));
      }
      writeAtomic(igPath, plan.nextGitignore);
      for (const c of plan.report.changes) {
        if (c.kind === 'gitignore') c.status = 'applied';
      }
    }

    // Write manifest edits
    for (const [relFile, content] of plan.manifestContents.entries()) {
      const abs = path.join(root, relFile);
      if (fs.existsSync(abs)) {
        fs.copyFileSync(abs, path.join(backupDir, path.basename(relFile) + '.bak'));
      }
      writeAtomic(abs, content);
      for (const r of plan.report.manifestRewrites) {
        if (r.file === relFile) r.status = 'applied';
      }
      for (const c of plan.report.changes) {
        if (c.kind === 'manifest' && c.path === relFile) c.status = 'applied';
      }
    }

    // Write .multica/environments.toml
    if (plan.writeMultica) {
      const mcPath = path.join(root, MULTICA_ENV_PATH);
      writeAtomic(mcPath, getMulticaTemplate());
      for (const c of plan.report.changes) {
        if (c.kind === 'multica') c.status = 'applied';
      }
    }

    return plan.report;
  } finally {
    if (lockFd !== null) {
      fs.closeSync(lockFd);
      fs.rmSync(lockPath, { force: true });
    }
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
}
