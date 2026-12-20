import fs from 'node:fs';
import path from 'node:path';
import { BlockedError } from '../errors.js';
import { gitStdout, runGit } from '../git/exec.js';
import { acquireWriteLock, releaseWriteLock } from '../state/lock.js';
import { opLogPath, projectStateDir } from '../state/paths.js';
import { readGeneration } from '../state/store.js';
import { assertWritableActiveWorkspace, readUnfinishedOps } from '../workspaces/switch.js';
import type { RemixPlan } from './plan.js';

export interface RemixConfirmation {
  format: 1;
  planId: string;
  planDigest: string;
  approver: string;
  issueRef: string;
  confirmedAt: string;
}

export interface RemixApplyResult {
  format: 1;
  planId: string;
  requestId: string;
  planDigest: string;
  baseSha: string;
  patchedFiles: string[];
  reworkTodo: string[];
  protectedRefs: string[];
  sourceLfsRetention: Array<{ sourceSha: string; sourcePath: string; blobId?: string }>;
  changeRecordPath: string;
  recordPath: string;
  deduplicated: boolean;
  appliedAt: string;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function appendOpLog(
  homeDir: string,
  projectId: string,
  entry: Record<string, unknown>,
): void {
  const file = opLogPath(homeDir, projectId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(
    file,
    `${JSON.stringify({ ...entry, timestamp: new Date().toISOString() })}\n`,
    'utf8',
  );
}

function remixConfirmPath(homeDir: string, projectId: string, planId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'remixes', `${planId}.confirm.json`);
}

function remixApplyRecordPath(homeDir: string, projectId: string, requestId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'remixes', `apply-${requestId}.json`);
}

export function confirmRemix(options: {
  homeDir: string;
  plan: RemixPlan;
  approver: string;
  issueRef: string;
}): RemixConfirmation {
  if (options.plan.blockers.length > 0) {
    throw new BlockedError(
      'PLAN_HAS_BLOCKERS',
      options.plan.blockers.map((b) => b.code),
      `BLOCKED PLAN_HAS_BLOCKERS: cannot confirm plan ${options.plan.planId} with ${options.plan.blockers.length} blocker(s)`,
    );
  }
  const confirmation: RemixConfirmation = {
    format: 1,
    planId: options.plan.planId,
    planDigest: options.plan.planDigest,
    approver: options.approver,
    issueRef: options.issueRef,
    confirmedAt: new Date().toISOString(),
  };
  writeJsonAtomic(
    remixConfirmPath(options.homeDir, options.plan.projectId, options.plan.planId),
    confirmation,
  );
  return confirmation;
}

export function applyRemix(options: {
  homeDir: string;
  repoDir: string;
  plan: RemixPlan;
  requestId: string;
  env?: NodeJS.ProcessEnv;
}): RemixApplyResult {
  const { homeDir, repoDir, plan, requestId, env } = options;
  const lock = acquireWriteLock(homeDir, plan.projectId, `remix-apply:${requestId}`);
  const createdRefs: string[] = [];
  const fileBackups = new Map<string, Buffer | null>();
  let opStarted = false;
  try {
    // Write safety guards
    const unfinished = readUnfinishedOps(homeDir, plan.projectId);
    if (unfinished.length > 0) {
      throw new BlockedError(
        'OP_INTERRUPTED',
        unfinished.map((u) => `${u.op}:${u.ref ?? u.snapshotSha ?? ''}`),
        `BLOCKED OP_INTERRUPTED: ${unfinished.length} unfinished operation(s) must be recovered before applying remix`,
      );
    }
    assertWritableActiveWorkspace(homeDir, plan.projectId);

    // Idempotency check by requestId
    const reqPath = remixApplyRecordPath(homeDir, plan.projectId, requestId);
    if (fs.existsSync(reqPath)) {
      const existing = JSON.parse(fs.readFileSync(reqPath, 'utf8')) as RemixApplyResult;
      if (existing.planDigest !== plan.planDigest) {
        throw new BlockedError(
          'REQUEST_CONFLICT',
          [requestId, existing.planDigest, plan.planDigest],
          `BLOCKED REQUEST_CONFLICT: requestId ${requestId} already bound to digest ${existing.planDigest}`,
        );
      }
      return { ...existing, deduplicated: true };
    }

    // Require confirmation matching planDigest
    const confirmPath = remixConfirmPath(homeDir, plan.projectId, plan.planId);
    if (!fs.existsSync(confirmPath)) {
      throw new BlockedError(
        'CONFIRMATION_MISSING',
        [plan.planId],
        `BLOCKED CONFIRMATION_MISSING: plan ${plan.planId} has not been confirmed`,
      );
    }
    const confirmation = JSON.parse(fs.readFileSync(confirmPath, 'utf8')) as RemixConfirmation;
    if (confirmation.planDigest !== plan.planDigest) {
      throw new BlockedError(
        'CONFIRMATION_DIGEST_MISMATCH',
        [plan.planId, confirmation.planDigest, plan.planDigest],
        `BLOCKED CONFIRMATION_DIGEST_MISMATCH: confirmation digest does not match plan digest`,
      );
    }

    // Re-check generation (never skip generation === 0)
    const currentGen = readGeneration(homeDir, plan.projectId);
    if (currentGen !== plan.generation) {
      throw new BlockedError(
        'GENERATION_MISMATCH',
        [String(plan.generation), String(currentGen)],
        `BLOCKED GENERATION_MISMATCH: expected generation ${plan.generation}, current is ${currentGen}`,
      );
    }

    // Re-check baseSha against current HEAD
    const currentHead = gitStdout(['rev-parse', 'HEAD'], { cwd: repoDir, env });
    if (currentHead !== plan.baseSha) {
      throw new BlockedError(
        'BASE_CHANGED',
        [plan.baseSha, currentHead],
        `BLOCKED BASE_CHANGED: baseSha ${plan.baseSha} no longer matches HEAD ${currentHead}`,
      );
    }

    appendOpLog(homeDir, plan.projectId, {
      op: 'remix-apply',
      phase: 'started',
      ref: plan.planId,
      snapshotSha: plan.baseSha,
    });
    opStarted = true;

    // Create protected source refs (T7)
    const seenSources = new Set<string>();
    let idx = 1;
    for (const sel of plan.selections) {
      if (sel.inherited || seenSources.has(sel.sourceSha)) continue;
      seenSources.add(sel.sourceSha);
      const refName = `refs/videoflow/sources/${plan.planId}/${idx++}`;
      gitStdout(['update-ref', refName, sel.sourceSha], { cwd: repoDir, env });
      createdRefs.push(refName);
    }

    const patchedFiles: string[] = [];

    // Per-object patch of edit_decisions.json when present using mapped start_seconds (never hardcoded i * 10)
    const narrationSel = plan.selections.find((s) => s.kind === 'fullNarration' || s.kind === 'shotNarration');
    const segById = new Map((narrationSel?.narrationSegments ?? []).map((s) => [s.id, s]));
    for (const edRel of ['artifacts/edit_decisions.json', 'edit_decisions.json']) {
      const edAbs = path.join(repoDir, edRel);
      if (!fs.existsSync(edAbs)) continue;
      const ed = JSON.parse(fs.readFileSync(edAbs, 'utf8')) as {
        audio?: { narration?: { segments?: Array<Record<string, unknown>> } };
        [k: string]: unknown;
      };
      if (narrationSel?.narrationSegments && Array.isArray(ed.audio?.narration?.segments)) {
        fileBackups.set(edAbs, fs.readFileSync(edAbs));
        ed.audio!.narration!.segments.forEach((seg, i) => {
          const id = typeof seg.id === 'string' ? seg.id : '';
          const mapped = segById.get(id) ?? narrationSel.narrationSegments![i];
          if (mapped) {
            seg.start_seconds = mapped.startSeconds;
          }
        });
        writeJsonAtomic(edAbs, ed);
        patchedFiles.push(edRel);
      }
      break;
    }

    // Build source LFS retention list (T7)
    const sourceLfsRetention = plan.selections
      .filter((s) => !s.inherited)
      .map((s) => ({
        sourceSha: s.sourceSha,
        sourcePath: s.sourcePath,
        ...(s.blobId ? { blobId: s.blobId } : {}),
      }));

    // Write linked change record into videoflow/changes/ (T6)
    const changeRecordRel = `videoflow/changes/${plan.planId}.json`;
    const changeRecordAbs = path.join(repoDir, changeRecordRel);
    fileBackups.set(changeRecordAbs, fs.existsSync(changeRecordAbs) ? fs.readFileSync(changeRecordAbs) : null);
    writeJsonAtomic(changeRecordAbs, {
      format: 1,
      projectId: plan.projectId,
      changeId: plan.planId,
      planId: plan.planId,
      baseSha: plan.baseSha,
      reason: `remix apply for ${plan.planId}`,
      reworkTodo: plan.rebuildScope,
      createdAt: new Date().toISOString(),
    });
    patchedFiles.push(changeRecordRel);

    // Write remix record into repo
    const recordRel = `videoflow/remixes/${plan.planId}.json`;
    const recordAbs = path.join(repoDir, recordRel);
    fileBackups.set(recordAbs, fs.existsSync(recordAbs) ? fs.readFileSync(recordAbs) : null);
    patchedFiles.push(recordRel);

    const result: RemixApplyResult = {
      format: 1,
      planId: plan.planId,
      requestId,
      planDigest: plan.planDigest,
      baseSha: plan.baseSha,
      patchedFiles,
      reworkTodo: plan.rebuildScope,
      protectedRefs: [...createdRefs],
      sourceLfsRetention,
      changeRecordPath: changeRecordRel,
      recordPath: recordRel,
      deduplicated: false,
      appliedAt: new Date().toISOString(),
    };
    writeJsonAtomic(recordAbs, {
      ...result,
      confirmation,
      selections: plan.selections,
      decisions: plan.decisions,
    });
    writeJsonAtomic(reqPath, result);

    appendOpLog(homeDir, plan.projectId, {
      op: 'remix-apply',
      phase: 'completed',
      ref: plan.planId,
      snapshotSha: plan.baseSha,
    });
    return result;
  } catch (err) {
    // Roll back any protected refs and patched/created files from this failed apply
    for (const [abs, prev] of fileBackups) {
      if (prev === null) {
        if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
      } else {
        fs.writeFileSync(abs, prev);
      }
    }
    for (const refName of createdRefs) {
      runGit(['update-ref', '-d', refName], { cwd: repoDir, env, allowFail: true });
    }
    if (opStarted) {
      appendOpLog(homeDir, plan.projectId, {
        op: 'remix-apply',
        phase: 'failed',
        ref: plan.planId,
        snapshotSha: plan.baseSha,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  } finally {
    releaseWriteLock(homeDir, plan.projectId, lock.token);
  }
}

export function recoverOpLog(options: {
  homeDir: string;
  projectId: string;
  reason?: string;
}): { recovered: number } {
  const file = opLogPath(options.homeDir, options.projectId);
  if (!fs.existsSync(file)) return { recovered: 0 };
  const started = new Map<string, Record<string, unknown>>();
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as Record<string, unknown>;
      const key = `${String(e.op ?? '')}:${String(e.snapshotSha ?? '')}:${String(e.worktreeDir ?? '')}`;
      if (e.phase === 'started') started.set(key, e);
      else started.delete(key);
    } catch {
      continue;
    }
  }
  const ts = new Date().toISOString();
  for (const entry of started.values()) {
    fs.appendFileSync(
      file,
      `${JSON.stringify({
        op: entry.op,
        phase: 'failed',
        ref: entry.ref,
        snapshotSha: entry.snapshotSha,
        worktreeDir: entry.worktreeDir,
        error: options.reason ?? 'recovered via vf recover',
        timestamp: ts,
      })}\n`,
      'utf8',
    );
  }
  return { recovered: started.size };
}
