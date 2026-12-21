import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { beginChange, changeFilePath } from '../archive/change.js';
import { readCommittedArchivedStages } from '../archive/rework.js';
import { validateStageRecord } from '../contract/validate.js';
import type { ChangeTodoItem } from '../contract/types.js';
import { BlockedError } from '../errors.js';
import { gitStdout, runGit } from '../git/exec.js';
import { parseLfsPointer, showFileAt } from '../git/index.js';
import { validateJsonAgainstSchema } from '../openmontage.js';
import {
  acquireWriteLock,
  registerLockWriter,
  releaseWriteLock,
  unregisterLockWriter,
} from '../state/lock.js';
import { activeWorkspacePath, opLogPath, projectStateDir } from '../state/paths.js';
import { readAttemptState, readGeneration } from '../state/store.js';
import { assertWritableActiveWorkspace, readUnfinishedOps } from '../workspaces/switch.js';
import type { RemixPlan } from './plan.js';
import { computeSegmentOffset } from './timeline.js';

export interface RemixConfirmation {
  format: 1;
  planId: string;
  planDigest: string;
  approver: string;
  issueRef: string;
  confirmedAt: string;
  revoked?: {
    supersededBy?: string;
    reason?: string;
    revokedAt: string;
  };
}

export interface RemixApplyResult {
  format: 1;
  planId: string;
  attemptId: string;
  changeId: string;
  requestId: string;
  planDigest: string;
  baseSha: string;
  snapshotSha?: string;
  patchedFiles: string[];
  copiedAssets: Array<{ path: string; sha256: string; sourceSha: string; sourcePath?: string }>;
  reworkTodo: string[];
  protectedRefs: string[];
  sourceLfsRetention: Array<{ sourceSha: string; sourcePath: string; blobId?: string }>;
  attemptRecordPath: string;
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

function maybeInjectFault(env: NodeJS.ProcessEnv | undefined, checkpoint: string): void {
  const faultEnv = env ?? process.env;
  const allowTestFault =
    faultEnv.NODE_ENV !== 'production' &&
    (faultEnv.NODE_ENV === 'test' || faultEnv.VF_ENABLE_TEST_FAULTS === '1' || Boolean(process.env.NODE_TEST_CONTEXT));
  const fault = allowTestFault ? faultEnv.VF_TEST_FAULT : undefined;
  if (fault === `remix-apply:${checkpoint}`) {
    throw new BlockedError(
      'OP_INTERRUPTED',
      [checkpoint],
      `BLOCKED OP_INTERRUPTED: injected fault at ${checkpoint}`,
    );
  }
}

export function confirmRemix(options: {
  homeDir: string;
  plan: RemixPlan;
  approver: string;
  issueRef: string;
  supersedes?: string;
}): RemixConfirmation {
  if (options.plan.blockers.length > 0) {
    throw new BlockedError(
      'PLAN_HAS_BLOCKERS',
      options.plan.blockers.map((b) => b.code),
      `BLOCKED PLAN_HAS_BLOCKERS: cannot confirm plan ${options.plan.planId} with ${options.plan.blockers.length} blocker(s)`,
    );
  }
  const unresolved = options.plan.decisions.filter((d) => d.choices.length > 1 && !d.chosen);
  if (unresolved.length > 0) {
    throw new BlockedError(
      'DECISION_UNRESOLVED',
      unresolved.map((d) => `${d.code}:${d.target}`),
      `BLOCKED DECISION_UNRESOLVED: ${unresolved.length} decision(s) must be resolved before confirm`,
    );
  }
  const lock = acquireWriteLock(options.homeDir, options.plan.projectId, `remix-confirm:${options.plan.planId}`);
  try {
    if (options.supersedes) {
      const oldPath = remixConfirmPath(options.homeDir, options.plan.projectId, options.supersedes);
      if (fs.existsSync(oldPath)) {
        const oldConf = JSON.parse(fs.readFileSync(oldPath, 'utf8')) as RemixConfirmation;
        oldConf.revoked = {
          supersededBy: options.plan.planId,
          reason: 'superseded',
          revokedAt: new Date().toISOString(),
        };
        writeJsonAtomic(oldPath, oldConf);
      }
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
  } finally {
    releaseWriteLock(options.homeDir, options.plan.projectId, lock.token);
  }
}

function nextChangeId(repoDir: string, planId: string): string {
  const short = planId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'plan';
  const dir = path.join(repoDir, 'videoflow', 'changes');
  let maxN = 0;
  if (fs.existsSync(dir)) {
    const prefix = `chg-${short}-`;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(prefix) && name.endsWith('.json')) {
        const num = Number.parseInt(name.slice(prefix.length, -5), 10);
        if (Number.isFinite(num) && num > maxN) {
          maxN = num;
        }
      }
    }
  }
  return `chg-${short}-${maxN + 1}`;
}

const REMIX_STAGE_ORDER = ['research', 'script', 'scene_plan', 'assets', 'edit', 'compose', 'publish'];

function expandWithDownstream(stages: string[]): string[] {
  let minIdx = REMIX_STAGE_ORDER.length;
  for (const s of stages) {
    const idx = REMIX_STAGE_ORDER.indexOf(s);
    if (idx !== -1 && idx < minIdx) minIdx = idx;
  }
  if (minIdx === REMIX_STAGE_ORDER.length) {
    return Array.from(new Set(stages));
  }
  const expanded = new Set(stages);
  for (let i = minIdx; i < REMIX_STAGE_ORDER.length; i++) {
    const stage = REMIX_STAGE_ORDER[i];
    if (stage) expanded.add(stage);
  }
  return REMIX_STAGE_ORDER.filter((s) => expanded.has(s));
}

export function applyRemix(options: {
  homeDir: string;
  repoDir: string;
  plan: RemixPlan;
  requestId: string;
  attemptId?: string;
  changeId?: string;
  env?: NodeJS.ProcessEnv;
}): RemixApplyResult {
  const { homeDir, repoDir, plan, requestId, attemptId: requestedAttemptId, changeId: requestedChangeId, env } = options;
  const lock = acquireWriteLock(homeDir, plan.projectId, `remix-apply:${requestId}`);
  const writerToken = `apply:${requestId}`;
  registerLockWriter(homeDir, plan.projectId, lock.token, {
    pid: process.pid,
    token: writerToken,
    outputScope: 'videoflow/remixes/',
  });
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
    if (confirmation.revoked) {
      throw new BlockedError(
        'CONFIRMATION_REVOKED',
        [plan.planId, confirmation.revoked.supersededBy ?? 'revoked'],
        `BLOCKED CONFIRMATION_REVOKED: confirmation for plan ${plan.planId} was revoked`,
      );
    }
    if (confirmation.planDigest !== plan.planDigest) {
      throw new BlockedError(
        'CONFIRMATION_DIGEST_MISMATCH',
        [plan.planId, confirmation.planDigest, plan.planDigest],
        `BLOCKED CONFIRMATION_DIGEST_MISMATCH: confirmation digest does not match plan digest`,
      );
    }

    // C8: Refuse dirty tracked worktree before applying
    const dirty = gitStdout(['status', '--porcelain', '--untracked-files=no'], { cwd: repoDir, env });
    if (dirty.length > 0) {
      throw new BlockedError(
        'DIRTY_WORKTREE',
        dirty.split(/\r?\n/).filter(Boolean),
        `BLOCKED DIRTY_WORKTREE: worktree has uncommitted tracked changes`,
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

    // T1: Validate registered attempt when --attempt is provided
    if (requestedAttemptId !== undefined) {
      const attempt = readAttemptState(homeDir, plan.projectId, requestedAttemptId);
      if (attempt === null) {
        throw new BlockedError(
          'ATTEMPT_NOT_FOUND',
          [requestedAttemptId],
          `BLOCKED ATTEMPT_NOT_FOUND: attempt ${requestedAttemptId} is not registered for project ${plan.projectId}`,
        );
      }
      if (attempt.projectId !== plan.projectId) {
        throw new BlockedError(
          'ATTEMPT_PROJECT_MISMATCH',
          [requestedAttemptId, attempt.projectId, plan.projectId],
          `BLOCKED ATTEMPT_PROJECT_MISMATCH: attempt ${requestedAttemptId} belongs to ${attempt.projectId}, expected ${plan.projectId}`,
        );
      }
      if (attempt.status !== 'active') {
        throw new BlockedError(
          'ATTEMPT_NOT_ACTIVE',
          [requestedAttemptId, attempt.status],
          `BLOCKED ATTEMPT_NOT_ACTIVE: attempt ${requestedAttemptId} has status ${attempt.status}`,
        );
      }
      const expectedBranch = `attempt/${requestedAttemptId}`;
      const symRefCheck = runGit(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: repoDir, env, allowFail: true });
      const actualBranch = symRefCheck.status === 0 ? symRefCheck.stdout.trim() : '';
      if (actualBranch !== expectedBranch) {
        throw new BlockedError(
          'ATTEMPT_BRANCH_MISMATCH',
          [requestedAttemptId, expectedBranch, actualBranch || '(detached)'],
          `BLOCKED ATTEMPT_BRANCH_MISMATCH: expected branch ${expectedBranch}, got ${actualBranch || '(detached)'}`,
        );
      }
      if (fs.existsSync(attempt.worktreePath) && fs.existsSync(repoDir)) {
        const expectedReal = fs.realpathSync(attempt.worktreePath);
        const actualReal = fs.realpathSync(repoDir);
        if (expectedReal !== actualReal) {
          throw new BlockedError(
            'ATTEMPT_WORKTREE_MISMATCH',
            [requestedAttemptId, expectedReal, actualReal],
            `BLOCKED ATTEMPT_WORKTREE_MISMATCH: repoDir ${actualReal} does not match attempt worktree ${expectedReal}`,
          );
        }
      } else {
        throw new BlockedError(
          'ATTEMPT_WORKTREE_MISMATCH',
          [requestedAttemptId, attempt.worktreePath, repoDir],
          `BLOCKED ATTEMPT_WORKTREE_MISMATCH: attempt worktree path does not exist`,
        );
      }
      if (attempt.generation !== currentGen) {
        throw new BlockedError(
          'GENERATION_MISMATCH',
          [String(attempt.generation), String(currentGen)],
          `BLOCKED GENERATION_MISMATCH: attempt generation ${attempt.generation} does not match current generation ${currentGen}`,
        );
      }
    }

    const plannedFiles = Array.from(
      new Set([
        ...plan.selections.filter((s) => !s.inherited).map((s) => s.targetPath ?? s.sourcePath),
        'artifacts/scene_plan.json',
        'artifacts/edit_decisions.json',
        'artifacts/asset_manifest.json',
      ]),
    );
    const plannedRefs = Array.from(
      new Set(plan.selections.filter((s) => !s.inherited).map((s) => s.sourceSha)),
    ).map((_, i) => `refs/videoflow/sources/${plan.planId}/${i + 1}`);

    appendOpLog(homeDir, plan.projectId, {
      op: 'remix-apply',
      phase: 'started',
      ref: plan.planId,
      snapshotSha: plan.baseSha,
      worktreeDir: repoDir,
      touchedFiles: plannedFiles,
      createdRefs: plannedRefs,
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
    maybeInjectFault(env, 'after-refs');

    const patchedFiles: string[] = [];
    const copiedAssets: Array<{ path: string; sha256: string; sourceSha: string; sourcePath: string }> = [];

    // 1. Copy & verify non-inherited source objects (including narration stems and C6 remaps)
    const copyAndVerify = (sourceSha: string, sourceRel: string, destRel: string): void => {
      const bytes = execFileSync('git', ['-C', repoDir, 'show', `${sourceSha}:${sourceRel}`], {
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, ...env },
      });
      const maybeText = bytes.length < 256 ? bytes.toString('utf8') : '';
      const ptrMatch = maybeText.startsWith('version https://git-lfs.github.com/spec/v1')
        ? maybeText.match(/^oid sha256:([0-9a-f]{64})$/m)
        : null;
      const expectedSha256 = ptrMatch
        ? ptrMatch[1]!
        : createHash('sha256').update(bytes).digest('hex');
      const targetAbs = path.join(repoDir, destRel);
      if (!fileBackups.has(targetAbs)) {
        fileBackups.set(targetAbs, fs.existsSync(targetAbs) ? fs.readFileSync(targetAbs) : null);
      }
      fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
      if (ptrMatch) {
        const rawCommonDir = gitStdout(['rev-parse', '--git-common-dir'], { cwd: repoDir, env });
        const commonDir = path.isAbsolute(rawCommonDir)
          ? rawCommonDir
          : path.resolve(repoDir, rawCommonDir);
        const lfsObj = path.join(
          commonDir,
          'lfs',
          'objects',
          expectedSha256.slice(0, 2),
          expectedSha256.slice(2, 4),
          expectedSha256,
        );
        if (!fs.existsSync(lfsObj)) {
          throw new BlockedError(
            'LFS_MISSING',
            [sourceRel, expectedSha256],
            `BLOCKED LFS_MISSING: LFS object ${expectedSha256} for ${sourceRel} not found`,
          );
        }
        fs.copyFileSync(lfsObj, targetAbs);
      } else {
        fs.writeFileSync(targetAbs, bytes);
      }
      const actualSha256 = createHash('sha256').update(fs.readFileSync(targetAbs)).digest('hex');
      if (actualSha256 !== expectedSha256) {
        throw new BlockedError(
          'LFS_OID_MISMATCH',
          [destRel, expectedSha256, actualSha256],
          `BLOCKED LFS_OID_MISMATCH: copied ${destRel} failed SHA-256 verification`,
        );
      }
      copiedAssets.push({ path: destRel, sha256: actualSha256, sourceSha, sourcePath: sourceRel });
      if (!patchedFiles.includes(destRel)) patchedFiles.push(destRel);
    };

    for (const sel of plan.selections) {
      if (sel.inherited) continue;
      if (sel.kind === 'fullNarration' || sel.kind === 'shotNarration') {
        for (const seg of sel.narrationSegments ?? []) {
          if (!seg.path) continue;
          copyAndVerify(sel.sourceSha, seg.path, seg.path);
        }
        continue;
      }
      copyAndVerify(sel.sourceSha, sel.sourcePath, sel.targetPath ?? sel.sourcePath);
    }
    maybeInjectFault(env, 'after-copy');

    // 2. Per-object patch of scene_plan.json when present (untouched scenes stay identical)
    for (const spRel of ['artifacts/scene_plan.json', 'scene_plan.json']) {
      const spAbs = path.join(repoDir, spRel);
      if (!fs.existsSync(spAbs)) continue;
      const sp = JSON.parse(fs.readFileSync(spAbs, 'utf8')) as {
        scenes?: Array<Record<string, unknown>>;
        [k: string]: unknown;
      };
      if (!Array.isArray(sp.scenes)) continue;
      let changed = false;
      for (const scene of sp.scenes) {
        const sid = typeof scene.id === 'string' ? scene.id : '';
        const lsid = typeof scene.logical_scene_id === 'string' ? scene.logical_scene_id : '';
        const sel = plan.selections.find(
          (s) => (s.kind === 'shotClip' || s.kind === 'shotVisual') && (s.target === sid || s.target === lsid),
        );
        if (!sel || sel.inherited) continue;
        if (sel.kind === 'shotClip' && sel.sourcePath.endsWith('.mp4')) {
          scene.clip = sel.sourcePath;
          changed = true;
        } else if (sel.kind === 'shotVisual') {
          scene.visual = sel.sourcePath;
          changed = true;
        }
      }
      if (changed) {
        fileBackups.set(spAbs, fs.readFileSync(spAbs));
        writeJsonAtomic(spAbs, sp);
        patchedFiles.push(spRel);
      }
      break;
    }

    // 3. Per-object patch of edit_decisions.json (native + legacy)
    const narrationSel = plan.selections.find((s) => s.kind === 'fullNarration' || s.kind === 'shotNarration');
    const extendDecisions = new Map(
      plan.decisions
        .filter((d) => d.code === 'AV_OVERRUN' && d.chosen === 'extend_still' && d.deltaSeconds)
        .map((d) => [d.target, d.deltaSeconds!]),
    );
    const hasAdjustNarration = plan.decisions.some(
      (d) => d.code === 'AV_OVERRUN' && d.chosen === 'adjust_narration',
    );
    for (const edRel of ['artifacts/edit_decisions.json', 'edit_decisions.json']) {
      const edAbs = path.join(repoDir, edRel);
      if (!fs.existsSync(edAbs)) continue;
      const ed = JSON.parse(fs.readFileSync(edAbs, 'utf8')) as {
        cuts?: Array<Record<string, unknown>>;
        audio?: { narration?: { segments?: Array<Record<string, unknown>> } };
        [k: string]: unknown;
      };
      const isNativeEd =
        Array.isArray(ed.cuts) &&
        ed.cuts.length > 0 &&
        (typeof ed.cuts[0]!.source === 'string' || typeof ed.cuts[0]!.out_seconds === 'number');
      let edChanged = false;
      const cutStartBySceneId = new Map<string, number>();
      if (Array.isArray(ed.cuts)) {
        let shiftAcc = 0;
        for (let i = 0; i < ed.cuts.length; i++) {
          const cut = ed.cuts[i]!;
          const sid = typeof cut.scene_id === 'string' ? cut.scene_id : `scene-${String(i + 1).padStart(2, '0')}`;
          const sel = plan.selections.find(
            (s) => s.kind === 'shotClip' && !s.inherited && s.target === sid,
          );
          if (sel) {
            const destPath = sel.targetPath ?? sel.sourcePath;
            if (isNativeEd) {
              cut.source = destPath;
            } else {
              cut.path = destPath;
            }
            edChanged = true;
          }
          const delta = extendDecisions.get(sid) ?? 0;
          if (isNativeEd && typeof cut.in_seconds === 'number' && typeof cut.out_seconds === 'number') {
            cutStartBySceneId.set(sid, shiftAcc);
            let outSec = cut.out_seconds;
            if (delta > 0) {
              outSec = Number((outSec + delta).toFixed(3));
              cut.out_seconds = outSec;
              edChanged = true;
            }
            shiftAcc += outSec - cut.in_seconds;
          } else if (typeof cut.start_seconds === 'number') {
            let startSec = cut.start_seconds;
            if (delta > 0) {
              startSec = Number((startSec + shiftAcc).toFixed(3));
              cut.start_seconds = startSec;
              if (typeof cut.duration_seconds === 'number') {
                cut.duration_seconds = Number((cut.duration_seconds + delta).toFixed(3));
              }
              edChanged = true;
            }
            cutStartBySceneId.set(sid, startSec);
            shiftAcc += delta;
          }
        }
      }
      if (narrationSel?.narrationSegments && ed.audio?.narration) {
        if (isNativeEd) {
          // Compute per-scene shift via shared timeline helper while preserving intra-scene offsets.
          const sceneCounts = new Map<string, number>();
          const minStartByScene = new Map<string, number>();
          for (const seg of narrationSel.narrationSegments) {
            sceneCounts.set(seg.sceneId, (sceneCounts.get(seg.sceneId) ?? 0) + 1);
            const cur = minStartByScene.get(seg.sceneId);
            if (cur === undefined || seg.startSeconds < cur) {
              minStartByScene.set(seg.sceneId, seg.startSeconds);
            }
          }
          const resolveSegStart = (next: { sceneId: string; startSeconds: number }): number => {
            const targetCutStart = cutStartBySceneId.get(next.sceneId);
            if (targetCutStart === undefined) return next.startSeconds;
            const count = sceneCounts.get(next.sceneId) ?? 1;
            if (count > 1) {
              const sourceSceneStart = minStartByScene.get(next.sceneId) ?? 0;
              const relOffset = computeSegmentOffset(next.startSeconds, 'absolute', sourceSceneStart);
              return Number((next.startSeconds >= targetCutStart ? next.startSeconds : targetCutStart + relOffset).toFixed(3));
            }
            return targetCutStart;
          };
          if (narrationSel.kind === 'fullNarration') {
            ed.audio.narration.segments = narrationSel.narrationSegments.map((next) => {
              const start = resolveSegStart(next);
              const end =
                next.endSeconds !== undefined
                  ? next.endSeconds
                  : next.durationSeconds !== undefined
                    ? Number((start + next.durationSeconds).toFixed(3))
                    : start;
              return {
                asset_id: next.id,
                start_seconds: start,
                end_seconds: end,
              };
            });
            edChanged = true;
          } else {
            const byId = new Map(narrationSel.narrationSegments.map((seg) => [seg.id, seg]));
            if (Array.isArray(ed.audio.narration.segments)) {
              for (const seg of ed.audio.narration.segments) {
                const aid = typeof seg.asset_id === 'string' ? seg.asset_id : '';
                const next = byId.get(aid);
                if (next) {
                  const start = resolveSegStart(next);
                  seg.start_seconds = start;
                  if (next.endSeconds !== undefined) {
                    seg.end_seconds = next.endSeconds;
                  } else if (next.durationSeconds !== undefined) {
                    seg.end_seconds = Number((start + next.durationSeconds).toFixed(3));
                  }
                  edChanged = true;
                }
              }
            }
          }
        } else {
          ed.audio.narration.segments = narrationSel.narrationSegments.map((seg) => ({
            id: seg.id,
            scene_id: seg.sceneId,
            path: seg.path,
            start_seconds: cutStartBySceneId.get(seg.sceneId) ?? seg.startSeconds,
            ...(seg.durationSeconds !== undefined ? { duration_seconds: seg.durationSeconds } : {}),
          }));
          edChanged = true;
        }
      }
      if (edChanged) {
        fileBackups.set(edAbs, fs.readFileSync(edAbs));
        writeJsonAtomic(edAbs, ed);
        if (!patchedFiles.includes(edRel)) patchedFiles.push(edRel);
        const omDir = env?.OPENMONTAGE_DIR ?? process.env.OPENMONTAGE_DIR;
        const venvPy = omDir ? path.join(omDir, '.venv', 'bin', 'python') : undefined;
        const pyBin = env?.OPENMONTAGE_PYTHON ?? process.env.OPENMONTAGE_PYTHON ?? (venvPy && fs.existsSync(venvPy) ? venvPy : 'python3');
        if (isNativeEd && omDir && fs.existsSync(path.join(omDir, 'schemas', 'artifacts', 'edit_decisions.schema.json'))) {
          const check = validateJsonAgainstSchema(omDir, pyBin, 'schemas/artifacts/edit_decisions.schema.json', edAbs, { ...process.env, ...env });
          if (!check.valid) {
            throw new BlockedError('SCHEMA_MISMATCH', [edRel], `BLOCKED SCHEMA_MISMATCH: ${check.error ?? 'edit_decisions validation failed'}`);
          }
        }
      }
      break;
    }

    // 3b. Per-object patch of native artifacts/asset_manifest.json when present
    const omManifestAbs = path.join(repoDir, 'artifacts', 'asset_manifest.json');
    if (fs.existsSync(omManifestAbs)) {
      const m = JSON.parse(fs.readFileSync(omManifestAbs, 'utf8')) as {
        assets?: unknown;
        [k: string]: unknown;
      };
      if (Array.isArray(m.assets)) {
        let mChanged = false;
        for (const asset of m.assets as Array<Record<string, unknown>>) {
          if ((asset.type === 'animation' || asset.type === 'video') && typeof asset.scene_id === 'string') {
            const sel = plan.selections.find(
              (s) => s.kind === 'shotClip' && !s.inherited && s.target === asset.scene_id,
            );
            if (sel) {
              asset.path = sel.targetPath ?? sel.sourcePath;
              if (sel.measuredDurationSeconds !== undefined) {
                asset.duration_seconds = sel.measuredDurationSeconds;
              }
              mChanged = true;
            }
          }
        }
        if (narrationSel && !narrationSel.inherited && narrationSel.narrationSegments?.length && narrationSel.kind === 'fullNarration') {
          const nonNarration = (m.assets as Array<Record<string, unknown>>).filter((a) => a.type !== 'narration');
          const nextNarration = narrationSel.narrationSegments.map((seg) => ({
            id: seg.id,
            scene_id: seg.sceneId,
            type: 'narration',
            source_tool: 'local-ffmpeg',
            path: seg.path,
            ...(seg.measuredDurationSeconds !== undefined
              ? { duration_seconds: seg.measuredDurationSeconds }
              : seg.durationSeconds !== undefined
                ? { duration_seconds: seg.durationSeconds }
                : {}),
          }));
          m.assets = [...nonNarration, ...nextNarration];
          mChanged = true;
        }
        if (mChanged) {
          fileBackups.set(omManifestAbs, fs.readFileSync(omManifestAbs));
          writeJsonAtomic(omManifestAbs, m);
          if (!patchedFiles.includes('artifacts/asset_manifest.json')) {
            patchedFiles.push('artifacts/asset_manifest.json');
          }
          const omDir = env?.OPENMONTAGE_DIR ?? process.env.OPENMONTAGE_DIR;
          const venvPy = omDir ? path.join(omDir, '.venv', 'bin', 'python') : undefined;
          const pyBin = env?.OPENMONTAGE_PYTHON ?? process.env.OPENMONTAGE_PYTHON ?? (venvPy && fs.existsSync(venvPy) ? venvPy : 'python3');
          if (omDir && fs.existsSync(path.join(omDir, 'schemas', 'artifacts', 'asset_manifest.schema.json'))) {
            const check = validateJsonAgainstSchema(omDir, pyBin, 'schemas/artifacts/asset_manifest.schema.json', omManifestAbs, { ...process.env, ...env });
            if (!check.valid) {
              throw new BlockedError('SCHEMA_MISMATCH', ['artifacts/asset_manifest.json'], `BLOCKED SCHEMA_MISMATCH: ${check.error ?? 'asset_manifest validation failed'}`);
            }
          }
        }
      }
    }
    maybeInjectFault(env, 'after-patch');

    // Build source LFS retention list (T7) with each narration stem's own blobId
    const resolveBlobId = (sha: string, relPath: string): string | undefined => {
      try {
        return gitStdout(['rev-parse', `${sha}:${relPath}`], { cwd: repoDir, env });
      } catch {
        return undefined;
      }
    };
    const sourceLfsRetention = plan.selections
      .filter((s) => !s.inherited)
      .flatMap((s) => {
        if ((s.kind === 'fullNarration' || s.kind === 'shotNarration') && s.narrationSegments?.length) {
          return s.narrationSegments.map((seg) => {
            const stemBlobId = resolveBlobId(s.sourceSha, seg.path);
            return {
              sourceSha: s.sourceSha,
              sourcePath: seg.path,
              ...(stemBlobId ? { blobId: stemBlobId } : {}),
            };
          });
        }
        return [
          {
            sourceSha: s.sourceSha,
            sourcePath: s.sourcePath,
            ...(s.blobId ? { blobId: s.blobId } : {}),
          },
        ];
      });

    // 4. Derive rework todo via src/archive/rework.ts (keyed by changeId, not planId)
    const changeId = requestedChangeId ?? nextChangeId(repoDir, plan.planId);
    const archivedStages = readCommittedArchivedStages(repoDir, changeId);
    const reworkTodo = plan.rebuildScope.filter((stage) => !archivedStages.has(stage));
    if (hasAdjustNarration && !reworkTodo.includes('narration')) {
      reworkTodo.unshift('narration');
    }

    // 5. Write attempt record linked to baseSha (never overwrite existing attempt metadata)
    const attemptId =
      requestedAttemptId ??
      `rmx-${plan.planId.slice(4)}-${requestId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8)}`;
    const attemptRecordRel = `videoflow/attempts/${attemptId}.json`;
    const attemptRecordAbs = path.join(repoDir, attemptRecordRel);
    if (!fs.existsSync(attemptRecordAbs)) {
      fileBackups.set(attemptRecordAbs, null);
      writeJsonAtomic(attemptRecordAbs, {
        format: 1,
        projectId: plan.projectId,
        attemptId,
        planId: plan.planId,
        startSha: plan.baseSha,
        createdAt: new Date().toISOString(),
      });
      patchedFiles.push(attemptRecordRel);
    }

    // 5b. Record validated import provenance events for copied assets so sibling remixes pass coverage
    if (copiedAssets.length > 0) {
      const importRecordRel = `videoflow/stages/remix-import-${plan.planId}.json`;
      const importRecordAbs = path.join(repoDir, importRecordRel);
      fileBackups.set(importRecordAbs, fs.existsSync(importRecordAbs) ? fs.readFileSync(importRecordAbs) : null);
      const importStage = validateStageRecord({
        format: 1,
        projectId: plan.projectId,
        pipeline: 'animated-explainer',
        stage: 'assets',
        attemptId,
        changeId,
        taskId: plan.planId,
        archiveTaskId: `remix-import-${plan.planId}`,
        runId: `remix-import-${plan.planId}`,
        retryCount: 0,
        baseSha: plan.baseSha,
        events: copiedAssets.map((c, idx) => {
          const blob = gitStdout(['rev-parse', '--verify', `${c.sourceSha}:${c.sourcePath}`], { cwd: repoDir, env });
          const rawText = showFileAt(repoDir, c.sourceSha, c.sourcePath, env);
          const pointer = parseLfsPointer(rawText);
          const content =
            pointer !== null
              ? { storage: 'lfs' as const, oid: `sha256:${pointer.oid.toLowerCase()}`, bytes: pointer.bytes }
              : { storage: 'git' as const, blobId: blob, bytes: Buffer.byteLength(rawText, 'utf8') };
          return {
            eventId: `remix-import-${plan.planId}:${idx + 1}`,
            action: 'import',
            inputs: [],
            path: c.path,
            evidence: [`${c.sourceSha}:${c.sourcePath}`],
            content,
          };
        }),
      });
      writeJsonAtomic(importRecordAbs, importStage);
      patchedFiles.push(importRecordRel);
    }

    // 6. Write linked standard ChangeRecord via beginChange (T2)
    const changeRecordRel = `videoflow/changes/${changeId}.json`;
    const changeRecordAbs = changeFilePath(repoDir, changeId);
    fileBackups.set(changeRecordAbs, fs.existsSync(changeRecordAbs) ? fs.readFileSync(changeRecordAbs) : null);
    const todoItems: ChangeTodoItem[] = reworkTodo.map((stage) => ({
      stage,
      action: 'rebuild',
      reason: `remix apply for ${plan.planId}`,
    }));
    const objectScope = plan.selections
      .filter((s) => !s.inherited)
      .map((s) => s.targetPath ?? s.sourcePath);
    const changeResult = beginChange({
      repoDir,
      projectId: plan.projectId,
      attemptId,
      changeId,
      taskId: plan.planId,
      plan: {
        planSummary: `remix apply for ${plan.planId}`,
        objectScope,
        dependsOn: [],
        todo: todoItems,
      },
      env,
    });
    patchedFiles.push(changeRecordRel);

    // 7. Write remix record into repo
    const recordRel = `videoflow/remixes/${plan.planId}.json`;
    const recordAbs = path.join(repoDir, recordRel);
    fileBackups.set(recordAbs, fs.existsSync(recordAbs) ? fs.readFileSync(recordAbs) : null);
    patchedFiles.push(recordRel);

    const result: RemixApplyResult = {
      format: 1,
      planId: plan.planId,
      attemptId,
      changeId: changeResult.record.changeId,
      requestId,
      planDigest: plan.planDigest,
      baseSha: plan.baseSha,
      patchedFiles,
      copiedAssets,
      reworkTodo,
      protectedRefs: [...createdRefs],
      sourceLfsRetention,
      attemptRecordPath: attemptRecordRel,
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

    // 8. Commit the applied attempt changes and pin ref if HEAD is detached
    runGit(['add', '--', ...patchedFiles], { cwd: repoDir, env });
    runGit(['commit', '-m', `remix: apply ${plan.planId} (${attemptId})`], { cwd: repoDir, env });
    const snapshotSha = gitStdout(['rev-parse', 'HEAD'], { cwd: repoDir, env });
    const symRef = runGit(['symbolic-ref', '-q', 'HEAD'], { cwd: repoDir, env, allowFail: true });
    if (symRef.status !== 0) {
      gitStdout(['update-ref', `refs/videoflow/attempts/${attemptId}`, snapshotSha], { cwd: repoDir, env });
    }
    result.snapshotSha = snapshotSha;
    writeJsonAtomic(reqPath, result);

    // 9. Atomically update active workspace record
    writeJsonAtomic(activeWorkspacePath(homeDir, plan.projectId), {
      format: 1,
      projectId: plan.projectId,
      mode: 'writable',
      snapshotSha,
      ref: attemptId,
      worktreeDir: repoDir,
      generation: currentGen,
      updatedAt: new Date().toISOString(),
    });

    appendOpLog(homeDir, plan.projectId, {
      op: 'remix-apply',
      phase: 'completed',
      ref: plan.planId,
      snapshotSha: plan.baseSha,
      worktreeDir: repoDir,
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
        worktreeDir: repoDir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  } finally {
    unregisterLockWriter(homeDir, plan.projectId, lock.token, writerToken);
    releaseWriteLock(homeDir, plan.projectId, lock.token);
  }
}

export function recoverOpLog(options: {
  homeDir: string;
  projectId: string;
  repoDir?: string;
  reason?: string;
  env?: NodeJS.ProcessEnv;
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
    const wt = typeof entry.worktreeDir === 'string' ? entry.worktreeDir : options.repoDir;
    const baseSha = typeof entry.snapshotSha === 'string' ? entry.snapshotSha : undefined;
    if (wt && fs.existsSync(wt)) {
      if (Array.isArray(entry.touchedFiles) && baseSha) {
        for (const rel of entry.touchedFiles) {
          if (typeof rel !== 'string') continue;
          const exists = runGit(['cat-file', '-e', `${baseSha}:${rel}`], { cwd: wt, env: options.env, allowFail: true });
          if (exists.status === 0) {
            runGit(['checkout', baseSha, '--', rel], { cwd: wt, env: options.env, allowFail: true });
          } else {
            const abs = path.join(wt, rel);
            if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
          }
        }
      }
      if (Array.isArray(entry.createdRefs)) {
        for (const refName of entry.createdRefs) {
          if (typeof refName !== 'string') continue;
          runGit(['update-ref', '-d', refName], { cwd: wt, env: options.env, allowFail: true });
        }
      }
    }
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

export interface RemixReopenResult {
  format: 1;
  projectId: string;
  attemptId: string;
  changeId: string;
  fromSnapshotSha: string;
  reason: string;
  stages: string[];
  changeRecordPath: string;
  snapshotSha: string;
  reopenedAt: string;
}

export function reopenRemix(options: {
  homeDir: string;
  repoDir: string;
  attemptId: string;
  fromSnapshotSha: string;
  reason: string;
  stages: string[];
  changeId?: string;
  projectId?: string;
  env?: NodeJS.ProcessEnv;
}): RemixReopenResult {
  const { homeDir, repoDir, attemptId, fromSnapshotSha, reason, stages, env } = options;
  if (!/^[0-9a-f]{40}$/i.test(fromSnapshotSha)) {
    throw new BlockedError(
      'INVALID_SNAPSHOT_SHA',
      [fromSnapshotSha],
      `BLOCKED INVALID_SNAPSHOT_SHA: --from must be a full 40-char snapshot SHA`,
    );
  }
  const attemptRecordPath = path.join(repoDir, 'videoflow', 'attempts', `${attemptId}.json`);
  let resolvedProjectId = options.projectId;
  if (!resolvedProjectId && fs.existsSync(attemptRecordPath)) {
    const parsed = JSON.parse(fs.readFileSync(attemptRecordPath, 'utf8')) as { projectId?: string };
    if (parsed.projectId) resolvedProjectId = parsed.projectId;
  }
  if (!resolvedProjectId) {
    throw new BlockedError(
      'ATTEMPT_PROJECT_MISSING',
      [attemptId],
      `BLOCKED ATTEMPT_PROJECT_MISSING: cannot determine projectId for attempt ${attemptId}; pass --project or ensure attempt record exists`,
    );
  }

  const lock = acquireWriteLock(homeDir, resolvedProjectId, `remix-reopen:${attemptId}`);
  const writerToken = `reopen:${attemptId}`;
  registerLockWriter(homeDir, resolvedProjectId, lock.token, {
    pid: process.pid,
    token: writerToken,
    outputScope: 'videoflow/changes/',
  });
  try {
    const attempt = readAttemptState(homeDir, resolvedProjectId, attemptId);
    if (attempt === null) {
      throw new BlockedError(
        'ATTEMPT_NOT_FOUND',
        [attemptId],
        `BLOCKED ATTEMPT_NOT_FOUND: attempt ${attemptId} is not registered for project ${resolvedProjectId}`,
      );
    }
    if (attempt.projectId !== resolvedProjectId) {
      throw new BlockedError(
        'ATTEMPT_PROJECT_MISMATCH',
        [attemptId, attempt.projectId, resolvedProjectId],
        `BLOCKED ATTEMPT_PROJECT_MISMATCH: attempt ${attemptId} belongs to ${attempt.projectId}, expected ${resolvedProjectId}`,
      );
    }
    if (attempt.status !== 'active') {
      throw new BlockedError(
        'ATTEMPT_NOT_ACTIVE',
        [attemptId, attempt.status],
        `BLOCKED ATTEMPT_NOT_ACTIVE: attempt ${attemptId} has status ${attempt.status}`,
      );
    }
    const expectedBranch = `attempt/${attemptId}`;
    const symRefCheck = runGit(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: repoDir, env, allowFail: true });
    const actualBranch = symRefCheck.status === 0 ? symRefCheck.stdout.trim() : '';
    if (actualBranch !== expectedBranch) {
      throw new BlockedError(
        'ATTEMPT_BRANCH_MISMATCH',
        [attemptId, expectedBranch, actualBranch || '(detached)'],
        `BLOCKED ATTEMPT_BRANCH_MISMATCH: expected branch ${expectedBranch}, got ${actualBranch || '(detached)'}`,
      );
    }
    if (!fs.existsSync(attempt.worktreePath) || !fs.existsSync(repoDir)) {
      throw new BlockedError(
        'ATTEMPT_WORKTREE_MISMATCH',
        [attemptId, attempt.worktreePath, repoDir],
        `BLOCKED ATTEMPT_WORKTREE_MISMATCH: attempt worktree path does not exist`,
      );
    }
    const expectedReal = fs.realpathSync(attempt.worktreePath);
    const actualReal = fs.realpathSync(repoDir);
    if (expectedReal !== actualReal) {
      throw new BlockedError(
        'ATTEMPT_WORKTREE_MISMATCH',
        [attemptId, expectedReal, actualReal],
        `BLOCKED ATTEMPT_WORKTREE_MISMATCH: repoDir ${actualReal} does not match attempt worktree ${expectedReal}`,
      );
    }
    const currentGen = readGeneration(homeDir, resolvedProjectId);
    if (attempt.generation !== currentGen) {
      throw new BlockedError(
        'GENERATION_MISMATCH',
        [String(attempt.generation), String(currentGen)],
        `BLOCKED GENERATION_MISMATCH: attempt generation ${attempt.generation} does not match current generation ${currentGen}`,
      );
    }
    const catCheck = runGit(['cat-file', '-e', `${fromSnapshotSha}^{commit}`], { cwd: repoDir, env, allowFail: true });
    if (catCheck.status !== 0) {
      throw new BlockedError(
        'SNAPSHOT_NOT_FOUND',
        [fromSnapshotSha],
        `BLOCKED SNAPSHOT_NOT_FOUND: snapshot ${fromSnapshotSha} does not exist`,
      );
    }
    const ancCheck = runGit(['merge-base', '--is-ancestor', fromSnapshotSha, 'HEAD'], { cwd: repoDir, env, allowFail: true });
    if (ancCheck.status !== 0) {
      throw new BlockedError(
        'SNAPSHOT_NOT_IN_ATTEMPT',
        [fromSnapshotSha, attemptId],
        `BLOCKED SNAPSHOT_NOT_IN_ATTEMPT: snapshot ${fromSnapshotSha} is not in attempt ${attemptId} history`,
      );
    }

    const expandedStages = expandWithDownstream(
      stages.map((s) => s.trim()).filter(Boolean),
    );
    if (expandedStages.length === 0) {
      throw new BlockedError(
        'REOPEN_STAGES_EMPTY',
        [attemptId],
        `BLOCKED REOPEN_STAGES_EMPTY: at least one stage must be specified`,
      );
    }

    const changeId = options.changeId ?? nextChangeId(repoDir, attemptId);
    const todo: ChangeTodoItem[] = expandedStages.map((stage) => ({
      stage,
      action: 'rebuild',
      reason: `reopen from ${fromSnapshotSha.slice(0, 8)}: ${reason}`,
    }));
    const changeResult = beginChange({
      repoDir,
      projectId: resolvedProjectId,
      attemptId,
      changeId,
      taskId: `reopen:${attemptId}`,
      plan: {
        planSummary: `reopen ${attemptId} from ${fromSnapshotSha.slice(0, 8)}: ${reason}`,
        objectScope: [],
        dependsOn: [],
        todo,
      },
      env,
    });
    const changeRecordRel = `videoflow/changes/${changeId}.json`;
    runGit(['add', '--', changeRecordRel], { cwd: repoDir, env });
    runGit(['commit', '-m', `remix: reopen ${attemptId} (${changeId})`], { cwd: repoDir, env });
    const snapshotSha = gitStdout(['rev-parse', 'HEAD'], { cwd: repoDir, env });

    return {
      format: 1,
      projectId: resolvedProjectId,
      attemptId,
      changeId: changeResult.record.changeId,
      fromSnapshotSha,
      reason,
      stages: expandedStages,
      changeRecordPath: changeRecordRel,
      snapshotSha,
      reopenedAt: new Date().toISOString(),
    };
  } finally {
    unregisterLockWriter(homeDir, resolvedProjectId, lock.token, writerToken);
    releaseWriteLock(homeDir, resolvedProjectId, lock.token);
  }
}
