import { assertGitCommitSha, assertPosixRelativePath } from '../paths.js';
import { assertSha256Hex } from './ids.js';
import { redactValue } from './redact.js';

export const PICK_RECORD_FORMAT = 'videoflow.pick/v1' as const;
export const PRODUCED_RECORD_FORMAT = 'videoflow.produced/v1' as const;
export const REQUEST_RECORD_FORMAT = 'videoflow.request/v1' as const;

export interface EvidencePointerRef {
  file: string;
  pointer: string;
}

export interface PickRecord {
  format: typeof PICK_RECORD_FORMAT;
  opId: string;
  source: {
    sha: string;
    path: string;
    tag?: string;
    pointer?: string;
  };
  target: {
    path: string;
    contentId: string;
    uses: EvidencePointerRef[];
  };
  mode: 'import' | 'replace';
  adoptCut: boolean;
  schemaStatus?: 'verified' | 'unverified' | 'not_applicable';
  createdAt?: string;
}

export interface ProducedRecord {
  format: typeof PRODUCED_RECORD_FORMAT;
  opId: string;
  runRef: string;
  outputs: Array<{
    path: string;
    contentId: string;
  }>;
  redoOf?: {
    sha: string;
    path: string;
  };
  candidateGroup?: string;
  createdAt?: string;
}

export interface RequestRecord {
  format: typeof REQUEST_RECORD_FORMAT;
  id: string;
  summary: string;
  author?: string;
  approvalRef?: string;
  createdAt?: string;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function reqString(obj: Record<string, unknown>, key: string, label: string): string {
  const v = obj[key];
  if (typeof v !== 'string' || v.trim() === '') {
    throw new Error(`${label}.${key} must be a non-empty string`);
  }
  return v;
}

function optString(obj: Record<string, unknown>, key: string, label: string): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') {
    throw new Error(`${label}.${key} must be a string`);
  }
  return v;
}

export function validatePickRecord(value: unknown): PickRecord {
  const rec = asRecord(value, 'pick');
  if (rec.format !== PICK_RECORD_FORMAT) {
    throw new Error(`pick.format must be ${PICK_RECORD_FORMAT}`);
  }
  const opId = reqString(rec, 'opId', 'pick');
  const sourceRec = asRecord(rec.source, 'pick.source');
  const sourceSha = reqString(sourceRec, 'sha', 'pick.source');
  assertGitCommitSha(sourceSha);
  const sourcePath = assertPosixRelativePath(reqString(sourceRec, 'path', 'pick.source'));
  const sourceTag = optString(sourceRec, 'tag', 'pick.source');
  const sourcePointer = optString(sourceRec, 'pointer', 'pick.source');

  const targetRec = asRecord(rec.target, 'pick.target');
  const targetPath = assertPosixRelativePath(reqString(targetRec, 'path', 'pick.target'));
  const contentId = reqString(targetRec, 'contentId', 'pick.target');
  assertSha256Hex(contentId);
  if (!Array.isArray(targetRec.uses)) {
    throw new Error('pick.target.uses must be an array');
  }
  const uses: EvidencePointerRef[] = targetRec.uses.map((u, idx) => {
    const ur = asRecord(u, `pick.target.uses[${idx}]`);
    return {
      file: assertPosixRelativePath(reqString(ur, 'file', `pick.target.uses[${idx}]`)),
      pointer: reqString(ur, 'pointer', `pick.target.uses[${idx}]`),
    };
  });

  const mode = reqString(rec, 'mode', 'pick');
  if (mode !== 'import' && mode !== 'replace') {
    throw new Error('pick.mode must be "import" or "replace"');
  }
  if (typeof rec.adoptCut !== 'boolean') {
    throw new Error('pick.adoptCut must be a boolean');
  }
  const createdAt = optString(rec, 'createdAt', 'pick');
  const schemaStatusRaw = optString(rec, 'schemaStatus', 'pick');
  const schemaStatus =
    schemaStatusRaw === 'verified' || schemaStatusRaw === 'unverified' || schemaStatusRaw === 'not_applicable'
      ? schemaStatusRaw
      : undefined;

  const out: PickRecord = {
    format: PICK_RECORD_FORMAT,
    opId,
    source: {
      sha: sourceSha,
      path: sourcePath,
      ...(sourceTag !== undefined ? { tag: sourceTag } : {}),
      ...(sourcePointer !== undefined ? { pointer: sourcePointer } : {}),
    },
    target: {
      path: targetPath,
      contentId,
      uses,
    },
    mode,
    adoptCut: rec.adoptCut,
    ...(schemaStatus !== undefined ? { schemaStatus } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
  return redactValue(out) as PickRecord;
}

export function validateProducedRecord(value: unknown): ProducedRecord {
  const rec = asRecord(value, 'produced');
  if (rec.format !== PRODUCED_RECORD_FORMAT) {
    throw new Error(`produced.format must be ${PRODUCED_RECORD_FORMAT}`);
  }
  const opId = reqString(rec, 'opId', 'produced');
  const runRef = reqString(rec, 'runRef', 'produced');
  if (!Array.isArray(rec.outputs) || rec.outputs.length === 0) {
    throw new Error('produced.outputs must be a non-empty array');
  }
  const outputs = rec.outputs.map((o, idx) => {
    const or = asRecord(o, `produced.outputs[${idx}]`);
    const p = assertPosixRelativePath(reqString(or, 'path', `produced.outputs[${idx}]`));
    const contentId = reqString(or, 'contentId', `produced.outputs[${idx}]`);
    assertSha256Hex(contentId);
    return { path: p, contentId };
  });
  let redoOf: ProducedRecord['redoOf'];
  if (rec.redoOf !== undefined) {
    const rr = asRecord(rec.redoOf, 'produced.redoOf');
    const sha = reqString(rr, 'sha', 'produced.redoOf');
    assertGitCommitSha(sha);
    const p = assertPosixRelativePath(reqString(rr, 'path', 'produced.redoOf'));
    redoOf = { sha, path: p };
  }
  const candidateGroup = optString(rec, 'candidateGroup', 'produced');
  const createdAt = optString(rec, 'createdAt', 'produced');

  const out: ProducedRecord = {
    format: PRODUCED_RECORD_FORMAT,
    opId,
    runRef,
    outputs,
    ...(redoOf !== undefined ? { redoOf } : {}),
    ...(candidateGroup !== undefined ? { candidateGroup } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
  return redactValue(out) as ProducedRecord;
}

export function validateRequestRecord(value: unknown): RequestRecord {
  const rec = asRecord(value, 'request');
  if (rec.format !== REQUEST_RECORD_FORMAT) {
    throw new Error(`request.format must be ${REQUEST_RECORD_FORMAT}`);
  }
  const id = reqString(rec, 'id', 'request');
  const summary = reqString(rec, 'summary', 'request');
  const author = optString(rec, 'author', 'request');
  const approvalRef = optString(rec, 'approvalRef', 'request');
  const createdAt = optString(rec, 'createdAt', 'request');

  const out: RequestRecord = {
    format: REQUEST_RECORD_FORMAT,
    id,
    summary,
    ...(author !== undefined ? { author } : {}),
    ...(approvalRef !== undefined ? { approvalRef } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
  return redactValue(out) as RequestRecord;
}
