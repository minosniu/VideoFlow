import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BlockedError, EXIT_CODE, VideoFlowError } from '../errors.js';

function validationErr(message: string): VideoFlowError {
  return new VideoFlowError(message, EXIT_CODE.VALIDATION, 'VALIDATION');
}

export interface HandoffFileEntry {
  path: string;
  sha256: string;
}

export interface HandoffStageEntry {
  stage: string;
  runId: string;
  files: HandoffFileEntry[];
}

export interface HandoffSpec {
  format: 1;
  projectId: string;
  issue: string;
  taskId: string;
  attemptId: string;
  changeId: string;
  authorizationId: string;
  seq: number;
  baseSha: string;
  finalPath: string;
  result?: {
    planId: string;
    resultId: string;
    entries: unknown[];
  };
  stages: HandoffStageEntry[];
}

function assertSafeRelativePath(rel: string): string {
  const norm = rel.replace(/\\/g, '/').trim();
  if (!norm || norm.startsWith('/') || norm.includes('..')) {
    throw validationErr(`Invalid handoff path: "${rel}"`);
  }
  if (norm.includes('$') || norm.includes('~')) {
    throw new BlockedError(
      'UNSAFE_PATH',
      [rel],
      `BLOCKED UNSAFE_PATH: path must not contain literal "$" or "~": ${rel}`,
    );
  }
  return norm;
}

export function loadAndValidateHandoffSpec(options: {
  specPath: string;
  repoDir: string;
}): HandoffSpec {
  if (!fs.existsSync(options.specPath)) {
    throw validationErr(`Handoff spec file not found: ${options.specPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(options.specPath, 'utf8')) as Partial<HandoffSpec>;
  if (raw.format !== 1) {
    throw validationErr('Handoff spec format must be 1.');
  }
  for (const key of ['projectId', 'issue', 'taskId', 'attemptId', 'changeId', 'authorizationId', 'baseSha', 'finalPath'] as const) {
    if (typeof raw[key] !== 'string' || raw[key]!.trim().length === 0) {
      throw validationErr(`Handoff spec "${key}" must be a non-empty string.`);
    }
  }
  if (!/^[0-9a-f]{40}$/.test(raw.baseSha!)) {
    throw validationErr('Handoff spec "baseSha" must be a 40-char hex git SHA.');
  }
  if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 1) {
    throw validationErr('Handoff spec "seq" must be a positive integer.');
  }
  const finalPath = assertSafeRelativePath(raw.finalPath!);
  if (!Array.isArray(raw.stages) || raw.stages.length === 0) {
    throw validationErr('Handoff spec "stages" must be a non-empty array.');
  }

  const seenPaths = new Set<string>();
  const stages: HandoffStageEntry[] = [];
  for (const stage of raw.stages) {
    if (!stage || typeof stage.stage !== 'string' || typeof stage.runId !== 'string' || !Array.isArray(stage.files)) {
      throw validationErr('Each handoff stage must include stage, runId, and files[].');
    }
    const files: HandoffFileEntry[] = [];
    for (const file of stage.files) {
      const rel = assertSafeRelativePath(file.path);
      if (seenPaths.has(rel)) {
        throw new BlockedError(
          'DUPLICATE_HANDOFF_PATH',
          [rel],
          `BLOCKED DUPLICATE_HANDOFF_PATH: ${rel} appears in more than one stage`,
        );
      }
      seenPaths.add(rel);
      const full = path.join(options.repoDir, rel);
      if (!fs.existsSync(full)) {
        throw new BlockedError(
          'HANDOFF_FILE_MISSING',
          [rel],
          `BLOCKED HANDOFF_FILE_MISSING: ${rel}`,
        );
      }
      const actualSha = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      if (file.sha256 && actualSha !== file.sha256) {
        throw new BlockedError(
          'HANDOFF_DIGEST_MISMATCH',
          [rel],
          `BLOCKED HANDOFF_DIGEST_MISMATCH: ${rel} expected ${file.sha256}, got ${actualSha}`,
        );
      }
      files.push({ path: rel, sha256: actualSha });
    }
    stages.push({ stage: stage.stage, runId: stage.runId, files });
  }

  return {
    format: 1,
    projectId: raw.projectId!,
    issue: raw.issue!,
    taskId: raw.taskId!,
    attemptId: raw.attemptId!,
    changeId: raw.changeId!,
    authorizationId: raw.authorizationId!,
    seq: raw.seq,
    baseSha: raw.baseSha!,
    finalPath,
    ...(raw.result ? { result: raw.result } : {}),
    stages,
  };
}
