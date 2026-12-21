import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { StageEvent, StageRecord } from '../contract/types.js';
import { validateStageRecord } from '../contract/validate.js';
import { BlockedError, EXIT_CODE, VideoFlowError } from '../errors.js';
import { gitStdout, parseLfsPointer, showFileAt } from '../git/index.js';
import { loadGraph, producerForPath } from '../relations/graph.js';
import { acquireWriteLock, releaseWriteLock } from '../state/lock.js';
import { defaultHomeDir } from '../paths.js';

export interface EvidenceFileRef {
  path: string;
  sha256: string;
}

export interface EvidenceInheritanceItem {
  kind: 'inherit';
  path: string;
  sourceSha: string;
  sourcePath: string;
  receiptPath: string;
  stagePath: string;
  eventId?: string;
  inputs?: StageEvent['inputs'];
}

export interface EvidenceReproductionItem {
  kind: 'reproduction';
  path: string;
  inputSha: string;
  script: EvidenceFileRef;
  inputs: EvidenceFileRef[];
  output: EvidenceFileRef;
  eventId?: string;
  runId: string;
  toolVersions: Record<string, string>;
  reproducedBy: string;
  reproducedAt: string;
  note?: string;
  stageInputs?: StageEvent['inputs'];
}

export type EvidenceImportItem = EvidenceInheritanceItem | EvidenceReproductionItem;

export interface EvidenceImportSpec {
  format: 1;
  projectId: string;
  pipeline?: string;
  attemptId?: string;
  changeId?: string;
  items: EvidenceImportItem[];
}

export interface EvidenceImportOptions {
  repoDir: string;
  homeDir?: string;
  projectId: string;
  planId: string;
  specFile: string;
  env?: NodeJS.ProcessEnv;
}

export interface EvidenceImportResult {
  status: 'imported' | 'unchanged';
  committed: boolean;
  commitSha: string;
  planId: string;
  stageFile: string;
  evidenceDir: string;
  importedPaths: string[];
}

const PLAN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertValidPlanId(planId: string): void {
  if (!PLAN_ID_RE.test(planId) || planId.includes('..') || planId.includes('/') || planId.includes('\\')) {
    throw new VideoFlowError(
      `Invalid planId "${planId}": must match ${PLAN_ID_RE.source} and contain no path traversal.`,
      EXIT_CODE.VALIDATION,
      'VALIDATION',
    );
  }
}

function normalizeSha256(value: string): string {
  const lower = value.trim().toLowerCase();
  return lower.startsWith('sha256:') ? lower.slice(7) : lower;
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function isCommitSha(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value);
}

function blobAt(repoDir: string, sha: string, rel: string, env?: NodeJS.ProcessEnv): string | null {
  try {
    return gitStdout(['rev-parse', '--verify', `${sha}:${rel}`], { cwd: repoDir, env });
  } catch {
    return null;
  }
}

function readGitBytesAt(repoDir: string, sha: string, rel: string, env?: NodeJS.ProcessEnv): Buffer | null {
  const blob = blobAt(repoDir, sha, rel, env);
  if (blob === null) return null;
  const content = showFileAt(repoDir, sha, rel, env);
  return Buffer.from(content, 'utf8');
}

function fileContentDigestAt(
  repoDir: string,
  sha: string,
  rel: string,
  env?: NodeJS.ProcessEnv,
): { sha256: string; content: StageEvent['content'] } | null {
  const blob = blobAt(repoDir, sha, rel, env);
  if (blob === null) return null;
  const rawText = showFileAt(repoDir, sha, rel, env);
  const pointer = parseLfsPointer(rawText);
  if (pointer !== null) {
    return {
      sha256: pointer.oid.toLowerCase(),
      content: {
        storage: 'lfs',
        oid: `sha256:${pointer.oid.toLowerCase()}`,
        bytes: pointer.bytes,
      },
    };
  }
  const bytes = Buffer.from(rawText, 'utf8');
  return {
    sha256: sha256Hex(bytes),
    content: {
      storage: 'git',
      blobId: blob,
      bytes: bytes.byteLength,
    },
  };
}

function resolveScriptFile(specFile: string, repoDir: string, scriptPath: string): string {
  if (path.isAbsolute(scriptPath) && fs.existsSync(scriptPath)) {
    return scriptPath;
  }
  const fromSpecDir = path.resolve(path.dirname(specFile), scriptPath);
  if (fs.existsSync(fromSpecDir)) {
    return fromSpecDir;
  }
  const fromRepoDir = path.resolve(repoDir, scriptPath);
  if (fs.existsSync(fromRepoDir)) {
    return fromRepoDir;
  }
  throw new VideoFlowError(`Reproduction script not found: ${scriptPath}`, EXIT_CODE.VALIDATION, 'EVIDENCE_SCRIPT_MISSING');
}

function entryMatchesPathAndDigest(entry: Record<string, unknown>, targetSha256: string, sourcePath: string): boolean {
  const entryPath = typeof entry.path === 'string' ? entry.path : undefined;
  const digestRaw =
    typeof entry.sha256 === 'string'
      ? entry.sha256
      : typeof entry.oid === 'string'
        ? entry.oid
        : typeof entry.contentId === 'string'
          ? entry.contentId
          : undefined;
  if (entryPath === undefined || digestRaw === undefined) return false;
  return entryPath === sourcePath && normalizeSha256(digestRaw) === targetSha256.toLowerCase();
}

function receiptMatchesOid(receipt: unknown, targetSha256: string, sourcePath: string): boolean {
  if (receipt === null || typeof receipt !== 'object') return false;
  const obj = receipt as Record<string, unknown>;
  if (Array.isArray(obj.outputs)) {
    return obj.outputs.some(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        entryMatchesPathAndDigest(entry as Record<string, unknown>, targetSha256, sourcePath),
    );
  }
  return entryMatchesPathAndDigest(obj, targetSha256, sourcePath);
}

function stageMatchesSource(
  stage: Partial<StageRecord>,
  sourcePath: string,
  sourceDigest: { sha256: string; content: StageEvent['content'] },
): boolean {
  if (!Array.isArray(stage.events)) return false;
  return stage.events.some((ev) => {
    if (ev.path !== sourcePath) return false;
    if (ev.content?.storage === 'lfs' && sourceDigest.content?.storage === 'lfs') {
      return ev.content.oid.toLowerCase() === sourceDigest.content.oid.toLowerCase();
    }
    if (ev.content?.storage === 'git' && sourceDigest.content?.storage === 'git') {
      return ev.content.blobId === sourceDigest.content.blobId;
    }
    return false;
  });
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function eventsMatchIdentically(existing: StageEvent[], next: StageEvent[]): boolean {
  if (existing.length !== next.length) return false;
  const byPath = new Map(existing.map((e) => [e.path, e]));
  return next.every((ev) => {
    const prev = byPath.get(ev.path);
    if (prev === undefined) return false;
    return (
      JSON.stringify(prev.content ?? null) === JSON.stringify(ev.content ?? null) &&
      JSON.stringify(prev.evidence) === JSON.stringify(ev.evidence) &&
      JSON.stringify(prev.inputs ?? []) === JSON.stringify(ev.inputs ?? []) &&
      prev.action === ev.action
    );
  });
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, val) => {
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(val as Record<string, unknown>).sort()) {
        sorted[k] = (val as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return val;
  });
}

function rollbackFiles(
  repoDir: string,
  backups: Map<string, Buffer | null>,
  filesToUnstage: string[],
  env?: NodeJS.ProcessEnv,
): void {
  if (filesToUnstage.length > 0) {
    try {
      gitStdout(['reset', '-q', '--', ...filesToUnstage], { cwd: repoDir, env });
    } catch {
      // Best-effort unstage during rollback
    }
  }
  for (const [absPath, previous] of backups) {
    try {
      if (previous === null) {
        if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
        const dir = path.dirname(absPath);
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
        }
      } else {
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, previous);
      }
    } catch {
      // Best-effort restore during rollback
    }
  }
}

export function importEvidence(options: EvidenceImportOptions): EvidenceImportResult {
  const { repoDir, projectId, planId, specFile, env } = options;
  const homeDir = options.homeDir ?? env?.VIDEOFLOW_HOME ?? defaultHomeDir(repoDir);

  // 1. Validate planId before touching filesystem
  assertValidPlanId(planId);

  if (!fs.existsSync(specFile)) {
    throw new VideoFlowError(`Evidence spec file not found: ${specFile}`, EXIT_CODE.VALIDATION, 'VALIDATION');
  }
  const spec = JSON.parse(fs.readFileSync(specFile, 'utf8')) as EvidenceImportSpec;
  if (spec.format !== 1 || !Array.isArray(spec.items) || spec.items.length === 0) {
    throw new VideoFlowError('Invalid evidence spec: expected format 1 and non-empty items.', EXIT_CODE.VALIDATION, 'VALIDATION');
  }
  if (spec.projectId !== projectId) {
    throw new VideoFlowError(
      `Evidence spec projectId "${spec.projectId}" does not match --project "${projectId}".`,
      EXIT_CODE.VALIDATION,
      'VALIDATION',
    );
  }

  // 2. Acquire project write lock
  const lock = acquireWriteLock(homeDir, projectId, `evidence-import:${planId}`);
  try {
    // 3. Refuse non-empty staging area (index) so unrelated files can never be swept in
    const staged = gitStdout(['diff', '--cached', '--name-only'], { cwd: repoDir, env }).trim();
    if (staged !== '') {
      throw new BlockedError(
        'EVIDENCE_DIRTY_INDEX',
        staged.split('\n').filter(Boolean),
        `BLOCKED EVIDENCE_DIRTY_INDEX: git staging area is not empty (${staged.split('\n').join(', ')}).`,
      );
    }

    const headSha = gitStdout(['rev-parse', 'HEAD'], { cwd: repoDir, env });
    const archiveTaskId = `evidence-import-${planId}`;
    const stageFileRel = `videoflow/stages/${archiveTaskId}.json`;
    const evidenceDirRel = `videoflow/evidence/${planId}`;
    const reproFileRel = `${evidenceDirRel}/reproduction.json`;

    // Read existing stage record and reproduction.json from HEAD (never from working tree)
    const existingHeadStageBytes = readGitBytesAt(repoDir, headSha, stageFileRel, env);
    const existingHeadStage =
      existingHeadStageBytes !== null ? (JSON.parse(existingHeadStageBytes.toString('utf8')) as StageRecord) : null;
    const existingHeadReproBytes = readGitBytesAt(repoDir, headSha, reproFileRel, env);
    const existingHeadRepro =
      existingHeadReproBytes !== null ? (JSON.parse(existingHeadReproBytes.toString('utf8')) as unknown) : null;

    const graph = loadGraph(repoDir, headSha, env);

    const verifiedEvents: StageEvent[] = [];
    const reproRecords: Array<Record<string, unknown>> = [];
    const scriptsToCopy: Array<{ srcAbs: string; destRel: string }> = [];
    const usedScriptNames = new Set<string>();

    // 4. ALWAYS run full verification for every item
    for (let i = 0; i < spec.items.length; i += 1) {
      const item = spec.items[i]!;
      const existingProducer = producerForPath(graph, item.path);
      const isSameEvidenceStage =
        existingProducer !== undefined &&
        existingProducer.stage === 'evidence.import' &&
        existingHeadStage !== null &&
        existingHeadStage.archiveTaskId === archiveTaskId &&
        existingHeadStage.events.some((e) => e.path === item.path);

      if (existingProducer !== undefined && !isSameEvidenceStage) {
        throw new BlockedError(
          'EVIDENCE_ALREADY_EXISTS',
          [item.path],
          `BLOCKED EVIDENCE_ALREADY_EXISTS: ${item.path} already has a provenance record in stage ${existingProducer.stage}.`,
        );
      }

      if (item.kind === 'inherit') {
        if (!isCommitSha(item.sourceSha)) {
          throw new VideoFlowError(`Invalid sourceSha for ${item.path}: ${item.sourceSha}`, EXIT_CODE.VALIDATION, 'VALIDATION');
        }
        const headDigest = fileContentDigestAt(repoDir, headSha, item.path, env);
        if (headDigest === null) {
          throw new BlockedError('EVIDENCE_TARGET_MISSING', [item.path], `Target file missing at HEAD: ${item.path}`);
        }
        const sourceDigest = fileContentDigestAt(repoDir, item.sourceSha, item.sourcePath, env);
        if (sourceDigest === null) {
          throw new BlockedError(
            'EVIDENCE_SOURCE_MISSING',
            [item.sourcePath],
            `Source file missing at ${item.sourceSha}:${item.sourcePath}`,
          );
        }
        if (headDigest.sha256 !== sourceDigest.sha256) {
          throw new BlockedError(
            'EVIDENCE_DIGEST_MISMATCH',
            [item.path],
            `BLOCKED EVIDENCE_DIGEST_MISMATCH: for ${item.path}: HEAD (${headDigest.sha256}) != ${item.sourceSha}:${item.sourcePath} (${sourceDigest.sha256})`,
          );
        }
        const receiptBytes = readGitBytesAt(repoDir, item.sourceSha, item.receiptPath, env);
        if (receiptBytes === null) {
          throw new BlockedError(
            'EVIDENCE_RECEIPT_MISSING',
            [item.receiptPath],
            `BLOCKED EVIDENCE_RECEIPT_MISSING: Source receipt missing at ${item.sourceSha}:${item.receiptPath}`,
          );
        }
        const receiptJson = JSON.parse(receiptBytes.toString('utf8')) as unknown;
        if (!receiptMatchesOid(receiptJson, sourceDigest.sha256, item.sourcePath)) {
          throw new BlockedError(
            'EVIDENCE_RECEIPT_MISMATCH',
            [item.receiptPath],
            `BLOCKED EVIDENCE_RECEIPT_MISMATCH: Source receipt ${item.sourceSha}:${item.receiptPath} does not match both path ${item.sourcePath} and digest ${sourceDigest.sha256}`,
          );
        }
        const stageBytes = readGitBytesAt(repoDir, item.sourceSha, item.stagePath, env);
        if (stageBytes === null) {
          throw new BlockedError(
            'EVIDENCE_STAGE_MISSING',
            [item.stagePath],
            `BLOCKED EVIDENCE_STAGE_MISSING: Source stage record missing at ${item.sourceSha}:${item.stagePath}`,
          );
        }
        const stageJson = JSON.parse(stageBytes.toString('utf8')) as Partial<StageRecord>;
        if (!stageMatchesSource(stageJson, item.sourcePath, sourceDigest)) {
          throw new BlockedError(
            'EVIDENCE_STAGE_MISMATCH',
            [item.stagePath],
            `BLOCKED EVIDENCE_STAGE_MISMATCH: Source stage record ${item.sourceSha}:${item.stagePath} does not match ${item.sourcePath} (${sourceDigest.sha256})`,
          );
        }

        verifiedEvents.push({
          eventId: item.eventId ?? `${archiveTaskId}:${i + 1}`,
          action: 'import',
          inputs: item.inputs ?? [],
          path: item.path,
          evidence: [
            `${item.sourceSha}:${item.sourcePath}`,
            `${item.sourceSha}:${item.receiptPath}`,
            `${item.sourceSha}:${item.stagePath}`,
          ],
          content: headDigest.content,
        });
      } else if (item.kind === 'reproduction') {
        if (!isCommitSha(item.inputSha)) {
          throw new VideoFlowError(`Invalid inputSha for ${item.path}: ${item.inputSha}`, EXIT_CODE.VALIDATION, 'VALIDATION');
        }
        if (!Array.isArray(item.inputs) || item.inputs.length === 0) {
          throw new VideoFlowError(`Reproduction item for ${item.path} must declare inputs.`, EXIT_CODE.VALIDATION, 'VALIDATION');
        }
        // Required reproduction metadata
        if (
          typeof item.runId !== 'string' ||
          item.runId.trim() === '' ||
          typeof item.reproducedBy !== 'string' ||
          item.reproducedBy.trim() === '' ||
          typeof item.reproducedAt !== 'string' ||
          item.reproducedAt.trim() === '' ||
          item.toolVersions === null ||
          typeof item.toolVersions !== 'object' ||
          Object.keys(item.toolVersions).length === 0
        ) {
          throw new VideoFlowError(
            `Reproduction item for ${item.path} must include runId, toolVersions, reproducedBy, and reproducedAt.`,
            EXIT_CODE.VALIDATION,
            'VALIDATION',
          );
        }

        // 1. Verify script digest
        const scriptAbs = resolveScriptFile(specFile, repoDir, item.script.path);
        const scriptSha256 = sha256Hex(fs.readFileSync(scriptAbs));
        const expectedScriptSha = normalizeSha256(item.script.sha256);
        if (scriptSha256 !== expectedScriptSha) {
          throw new BlockedError(
            'EVIDENCE_SCRIPT_MISMATCH',
            [item.script.path],
            `BLOCKED EVIDENCE_SCRIPT_MISMATCH: Script digest mismatch for ${item.script.path}: actual (${scriptSha256}) != expected (${expectedScriptSha})`,
          );
        }

        // 2. Verify ALL inputs against item.inputSha (NOT HEAD)
        for (const inp of item.inputs) {
          const inpDigest = fileContentDigestAt(repoDir, item.inputSha, inp.path, env);
          if (inpDigest === null) {
            throw new BlockedError(
              'EVIDENCE_INPUT_MISSING',
              [inp.path],
              `BLOCKED EVIDENCE_INPUT_MISSING: Input missing at ${item.inputSha}:${inp.path}`,
            );
          }
          const expectedInpSha = normalizeSha256(inp.sha256);
          if (inpDigest.sha256 !== expectedInpSha) {
            throw new BlockedError(
              'EVIDENCE_INPUT_MISMATCH',
              [inp.path],
              `BLOCKED EVIDENCE_INPUT_MISMATCH: Input digest mismatch at ${item.inputSha}:${inp.path}: actual (${inpDigest.sha256}) != expected (${expectedInpSha})`,
            );
          }
        }

        // 3. Verify output against HEAD
        if (item.output.path !== item.path) {
          throw new VideoFlowError(
            `Output path "${item.output.path}" does not match item path "${item.path}".`,
            EXIT_CODE.VALIDATION,
            'VALIDATION',
          );
        }
        const headDigest = fileContentDigestAt(repoDir, headSha, item.output.path, env);
        if (headDigest === null) {
          throw new BlockedError(
            'EVIDENCE_OUTPUT_MISSING',
            [item.output.path],
            `BLOCKED EVIDENCE_OUTPUT_MISSING: Output file missing at HEAD: ${item.output.path}`,
          );
        }
        const expectedOutSha = normalizeSha256(item.output.sha256);
        if (headDigest.sha256 !== expectedOutSha) {
          throw new BlockedError(
            'EVIDENCE_OUTPUT_MISMATCH',
            [item.output.path],
            `BLOCKED EVIDENCE_OUTPUT_MISMATCH: Output digest mismatch at HEAD:${item.output.path}: actual (${headDigest.sha256}) != expected (${expectedOutSha})`,
          );
        }

        const reproIdx = reproRecords.length;
        const rawBase = path.basename(item.script.path);
        const scriptFileName = usedScriptNames.has(rawBase) ? `${reproIdx + 1}-${rawBase}` : rawBase;
        usedScriptNames.add(scriptFileName);
        const scriptDestRel = `${evidenceDirRel}/${scriptFileName}`;
        scriptsToCopy.push({ srcAbs: scriptAbs, destRel: scriptDestRel });

        reproRecords.push({
          kind: 'reproduction',
          path: item.path,
          inputSha: item.inputSha,
          script: {
            path: scriptDestRel,
            sha256: scriptSha256,
          },
          inputs: item.inputs.map((inp) => ({
            path: inp.path,
            sha256: normalizeSha256(inp.sha256),
          })),
          output: {
            path: item.output.path,
            sha256: expectedOutSha,
          },
          runId: item.runId,
          toolVersions: item.toolVersions,
          reproducedBy: item.reproducedBy,
          reproducedAt: item.reproducedAt,
          ...(item.note !== undefined ? { note: item.note } : {}),
        });

        verifiedEvents.push({
          eventId: item.eventId ?? `${archiveTaskId}:${i + 1}`,
          action: 'import',
          inputs: item.stageInputs ?? [],
          path: item.path,
          evidence: [`${reproFileRel}#/items/${reproIdx}`],
          content: headDigest.content,
        });
      } else {
        throw new VideoFlowError(`Unknown evidence item kind: ${String((item as { kind?: unknown }).kind)}`, EXIT_CODE.VALIDATION, 'VALIDATION');
      }
    }

    const nextReproPayload =
      reproRecords.length > 0
        ? {
            format: 1,
            kind: 'reproduction',
            projectId,
            planId,
            items: reproRecords,
          }
        : null;

    // 5. If HEAD already has a record for this planId, return unchanged ONLY when
    //    both all stage events (including inputs) and full reproduction.json match identically.
    //    Otherwise refuse to overwrite.
    if (existingHeadStage !== null) {
      const stageExact =
        existingHeadStage.stage === 'evidence.import' &&
        existingHeadStage.archiveTaskId === archiveTaskId &&
        eventsMatchIdentically(existingHeadStage.events, verifiedEvents);
      const reproExact = stableJson(existingHeadRepro) === stableJson(nextReproPayload);
      if (stageExact && reproExact) {
        return {
          status: 'unchanged',
          committed: false,
          commitSha: headSha,
          planId,
          stageFile: stageFileRel,
          evidenceDir: evidenceDirRel,
          importedPaths: spec.items.map((item) => item.path),
        };
      }
      throw new BlockedError(
        'EVIDENCE_ALREADY_EXISTS',
        spec.items.map((item) => item.path),
        `BLOCKED EVIDENCE_ALREADY_EXISTS: plan "${planId}" already has an evidence record in HEAD that does not match this spec.`,
      );
    }

    // 6. Validate stage record BEFORE writing ANY file to disk
    const stageRecord = validateStageRecord({
      format: 1,
      projectId,
      pipeline: spec.pipeline ?? 'animated-explainer',
      stage: 'evidence.import',
      attemptId: spec.attemptId ?? archiveTaskId,
      changeId: spec.changeId ?? planId,
      taskId: planId,
      archiveTaskId,
      runId: archiveTaskId,
      retryCount: 0,
      baseSha: headSha,
      events: verifiedEvents,
    });

    // 7. Write files with rollback support on any write/add/commit failure
    const backups = new Map<string, Buffer | null>();
    const filesToAdd: string[] = [];
    try {
      for (const s of scriptsToCopy) {
        const destAbs = path.join(repoDir, s.destRel);
        backups.set(destAbs, fs.existsSync(destAbs) ? fs.readFileSync(destAbs) : null);
        fs.mkdirSync(path.dirname(destAbs), { recursive: true });
        fs.copyFileSync(s.srcAbs, destAbs);
        filesToAdd.push(s.destRel);
      }

      if (reproRecords.length > 0) {
        const reproAbs = path.join(repoDir, reproFileRel);
        backups.set(reproAbs, fs.existsSync(reproAbs) ? fs.readFileSync(reproAbs) : null);
        writeJsonAtomic(reproAbs, {
          format: 1,
          kind: 'reproduction',
          projectId,
          planId,
          items: reproRecords,
        });
        filesToAdd.push(reproFileRel);
      }

      const stageAbs = path.join(repoDir, stageFileRel);
      backups.set(stageAbs, fs.existsSync(stageAbs) ? fs.readFileSync(stageAbs) : null);
      writeJsonAtomic(stageAbs, stageRecord);
      filesToAdd.push(stageFileRel);

      gitStdout(['add', '--', ...filesToAdd], { cwd: repoDir, env });
      gitStdout(['commit', '--only', '-m', `evidence: import verified provenance for ${planId}`, '--', ...filesToAdd], {
        cwd: repoDir,
        env,
      });
    } catch (err) {
      rollbackFiles(repoDir, backups, filesToAdd, env);
      throw err;
    }

    const newCommitSha = gitStdout(['rev-parse', 'HEAD'], { cwd: repoDir, env });
    return {
      status: 'imported',
      committed: true,
      commitSha: newCommitSha,
      planId,
      stageFile: stageFileRel,
      evidenceDir: evidenceDirRel,
      importedPaths: spec.items.map((item) => item.path),
    };
  } finally {
    releaseWriteLock(homeDir, projectId, lock.token);
  }
}
