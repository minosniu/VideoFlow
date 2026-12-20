import { VideoFlowError } from '../errors.js';
import { assertPosixRelativePath } from '../paths.js';
import {
  COMPONENT_ROLES,
  CONTRACT_FORMAT,
  EVENT_ACTIONS,
  NATIVE_STAGES,
  assertAttemptId,
  assertAuthorizationId,
  assertChangeId,
  assertEventId,
  assertGitBlobId,
  assertGitCommitSha,
  assertLfsOid,
  assertProjectId,
  assertReleaseId,
  assertRunId,
  assertSha256Hex,
  assertTaskId,
  type ComponentRole,
  type EventAction,
} from './ids.js';
import {
  isRecord,
  optionalString,
  requireArray,
  requireBoolean,
  requireNumber,
  requireRecord,
  requireString,
  requireStringArray,
} from './json.js';
import { parseJsonPointer } from './pointer.js';
import { collectSecretLeaks } from './redact.js';
import type {
  AttemptRecord,
  AuthorizationRecord,
  ChangeRecord,
  ContentId,
  ContractRecordKind,
  IdentityRecord,
  QueryResult,
  ReceiptRecord,
  ReleaseBody,
  StageEvent,
  StageRecord,
} from './types.js';

function fail(message: string): never {
  throw new VideoFlowError(message, 4, 'VALIDATION');
}

function assertFormatAndProject(record: Record<string, unknown>, label: string): {
  format: 1;
  projectId: string;
} {
  if (record.format !== CONTRACT_FORMAT) {
    fail(`${label}.format must be ${CONTRACT_FORMAT}.`);
  }
  const projectId = requireString(record, 'projectId', label);
  assertProjectId(projectId);
  if (Object.hasOwn(record, 'snapshotSha') && label !== 'query' && label !== 'release') {
    fail(`${label} must not contain its own snapshot SHA.`);
  }
  return { format: 1, projectId };
}

function parseContentId(value: unknown, label: string): ContentId {
  const record = requireRecord(value, label);
  const storage = requireString(record, 'storage', label);
  const bytes = requireNumber(record, 'bytes', label);
  if (!Number.isInteger(bytes) || bytes < 0) {
    fail(`${label}.bytes must be a non-negative integer.`);
  }
  if (storage === 'lfs') {
    const oid = requireString(record, 'oid', label);
    assertLfsOid(oid);
    return { storage: 'lfs', oid, bytes };
  }
  if (storage === 'git') {
    const blobId = requireString(record, 'blobId', label);
    assertGitBlobId(blobId);
    return { storage: 'git', blobId, bytes };
  }
  fail(`${label}.storage must be "lfs" or "git".`);
}

function parseEvent(value: unknown, index: number): StageEvent {
  const label = `stage.events[${index}]`;
  const record = requireRecord(value, label);
  const eventId = requireString(record, 'eventId', label);
  assertEventId(eventId);
  const action = requireString(record, 'action', label);
  if (!EVENT_ACTIONS.includes(action as EventAction)) {
    fail(`${label}.action "${action}" is not in the fixed action enum.`);
  }
  const inputs = requireArray(record, 'inputs', label).map((item, inputIndex) => {
    const inputLabel = `${label}.inputs[${inputIndex}]`;
    const input = requireRecord(item, inputLabel);
    const inputEventId = requireString(input, 'eventId', inputLabel);
    assertEventId(inputEventId);
    const contentId = requireString(input, 'contentId', inputLabel);
    return { eventId: inputEventId, contentId };
  });
  const evidence = requireStringArray(record, 'evidence', label);
  const event: StageEvent = {
    eventId,
    action: action as EventAction,
    inputs,
    evidence,
  };
  const pathValue = optionalString(record, 'path', label);
  if (pathValue !== undefined) {
    event.path = assertPosixRelativePath(pathValue);
  }
  if (record.content !== undefined) {
    event.content = parseContentId(record.content, `${label}.content`);
  }
  const assetId = optionalString(record, 'assetId', label);
  if (assetId !== undefined) event.assetId = assetId;
  const sceneId = optionalString(record, 'sceneId', label);
  if (sceneId !== undefined) event.sceneId = sceneId;
  const logicalSceneId = optionalString(record, 'logicalSceneId', label);
  if (logicalSceneId !== undefined) event.logicalSceneId = logicalSceneId;
  const sectionId = optionalString(record, 'sectionId', label);
  if (sectionId !== undefined) event.sectionId = sectionId;
  if (record.durationSeconds !== undefined) {
    event.durationSeconds = requireNumber(record, 'durationSeconds', label);
  }
  const role = optionalString(record, 'role', label);
  if (role !== undefined) {
    if (!COMPONENT_ROLES.includes(role as ComponentRole)) {
      fail(`${label}.role "${role}" is not a known component role.`);
    }
    event.role = role as ComponentRole;
  }
  const pointer = optionalString(record, 'pointer', label);
  if (pointer !== undefined) {
    parseJsonPointer(pointer);
    event.pointer = pointer;
  }
  const referrerPath = optionalString(record, 'referrerPath', label);
  if (referrerPath !== undefined) {
    event.referrerPath = assertPosixRelativePath(referrerPath);
  }
  const replacedEventId = optionalString(record, 'replacedEventId', label);
  if (replacedEventId !== undefined) {
    assertEventId(replacedEventId);
    event.replacedEventId = replacedEventId;
  }
  if ((action === 'replace' || action === 'delete') && event.replacedEventId === undefined) {
    fail(`${label} with action "${action}" must name replacedEventId.`);
  }
  if (action === 'reference') {
    if (event.referrerPath === undefined || event.pointer === undefined) {
      fail(`${label} with action "reference" must include referrerPath and pointer.`);
    }
  }
  return event;
}

export function validateAuthorization(value: unknown): AuthorizationRecord {
  const record = requireRecord(value, 'authorization');
  const base = assertFormatAndProject(record, 'authorization');
  const authorizationId = requireString(record, 'authorizationId', 'authorization');
  assertAuthorizationId(authorizationId);
  const budgetRaw = record.budgetUsd;
  let budgetUsd: number | null;
  if (budgetRaw === null) {
    budgetUsd = null;
  } else if (typeof budgetRaw === 'number' && Number.isFinite(budgetRaw) && budgetRaw >= 0) {
    budgetUsd = budgetRaw;
  } else {
    fail('authorization.budgetUsd must be a non-negative number or null.');
  }
  return {
    ...base,
    authorizationId,
    issueRef: requireString(record, 'issueRef', 'authorization'),
    authorizedBy: requireString(record, 'authorizedBy', 'authorization'),
    planVersion: requireString(record, 'planVersion', 'authorization'),
    scope: requireStringArray(record, 'scope', 'authorization'),
    providers: requireStringArray(record, 'providers', 'authorization'),
    budgetUsd,
    localRelease: requireBoolean(record, 'localRelease', 'authorization'),
    createdAt: requireString(record, 'createdAt', 'authorization'),
  };
}

export function validateAttempt(value: unknown): AttemptRecord {
  const record = requireRecord(value, 'attempt');
  const base = assertFormatAndProject(record, 'attempt');
  const attemptId = requireString(record, 'attemptId', 'attempt');
  assertAttemptId(attemptId);
  const branch = requireString(record, 'branch', 'attempt');
  if (branch !== `attempt/${attemptId}`) {
    fail(`attempt.branch must be "attempt/${attemptId}".`);
  }
  const startSha = requireString(record, 'startSha', 'attempt');
  assertGitCommitSha(startSha);
  const attempt: AttemptRecord = {
    ...base,
    attemptId,
    branch,
    startSha,
    createdAt: requireString(record, 'createdAt', 'attempt'),
  };
  const sourceReleaseId = optionalString(record, 'sourceReleaseId', 'attempt');
  if (sourceReleaseId !== undefined) {
    assertReleaseId(sourceReleaseId);
    attempt.sourceReleaseId = sourceReleaseId;
  }
  const issueRef = optionalString(record, 'issueRef', 'attempt');
  if (issueRef !== undefined) attempt.issueRef = issueRef;
  const requirement = optionalString(record, 'requirement', 'attempt');
  if (requirement !== undefined) attempt.requirement = requirement;
  return attempt;
}

export function validateChange(value: unknown): ChangeRecord {
  const record = requireRecord(value, 'change');
  const base = assertFormatAndProject(record, 'change');
  const changeId = requireString(record, 'changeId', 'change');
  assertChangeId(changeId);
  const attemptId = requireString(record, 'attemptId', 'change');
  assertAttemptId(attemptId);
  const startSha = requireString(record, 'startSha', 'change');
  assertGitCommitSha(startSha);
  const change: ChangeRecord = {
    ...base,
    changeId,
    attemptId,
    startSha,
    objectScope: requireStringArray(record, 'objectScope', 'change'),
    dependsOn: requireStringArray(record, 'dependsOn', 'change'),
    planSummary: requireString(record, 'planSummary', 'change'),
    createdAt: requireString(record, 'createdAt', 'change'),
  };
  const authorizationId = optionalString(record, 'authorizationId', 'change');
  if (authorizationId !== undefined) {
    assertAuthorizationId(authorizationId);
    change.authorizationId = authorizationId;
  }
  return change;
}

export function validateIdentity(value: unknown): IdentityRecord {
  const record = requireRecord(value, 'identity');
  const base = assertFormatAndProject(record, 'identity');
  const changeId = requireString(record, 'changeId', 'identity');
  assertChangeId(changeId);
  const runId = requireString(record, 'runId', 'identity');
  assertRunId(runId);
  const mappings = requireArray(record, 'mappings', 'identity').map((item, index) => {
    const label = `identity.mappings[${index}]`;
    const mapping = requireRecord(item, label);
    const pointer = requireString(mapping, 'pointer', label);
    parseJsonPointer(pointer);
    return {
      logicalSceneId: requireString(mapping, 'logicalSceneId', label),
      sceneId: requireString(mapping, 'sceneId', label),
      sectionId: requireString(mapping, 'sectionId', label),
      path: assertPosixRelativePath(requireString(mapping, 'path', label)),
      pointer,
      evidence: requireStringArray(mapping, 'evidence', label),
    };
  });
  const seen = new Set<string>();
  for (const mapping of mappings) {
    if (seen.has(mapping.logicalSceneId)) {
      fail(`identity has duplicate logicalSceneId "${mapping.logicalSceneId}".`);
    }
    seen.add(mapping.logicalSceneId);
  }
  return { ...base, changeId, runId, mappings };
}

export function validateStageRecord(value: unknown): StageRecord {
  const record = requireRecord(value, 'stage');
  const base = assertFormatAndProject(record, 'stage');
  const stage = requireString(record, 'stage', 'stage');
  if (
    !(NATIVE_STAGES as readonly string[]).includes(stage) &&
    !stage.includes('.')
  ) {
    fail(`stage.stage "${stage}" is not a native stage name.`);
  }
  const attemptId = requireString(record, 'attemptId', 'stage');
  assertAttemptId(attemptId);
  const changeId = requireString(record, 'changeId', 'stage');
  assertChangeId(changeId);
  const taskId = requireString(record, 'taskId', 'stage');
  assertTaskId(taskId);
  const archiveTaskId = requireString(record, 'archiveTaskId', 'stage');
  assertTaskId(archiveTaskId);
  const runId = requireString(record, 'runId', 'stage');
  assertRunId(runId);
  const retryCount = requireNumber(record, 'retryCount', 'stage');
  if (!Number.isInteger(retryCount) || retryCount < 0) {
    fail('stage.retryCount must be a non-negative integer.');
  }
  const baseSha = requireString(record, 'baseSha', 'stage');
  assertGitCommitSha(baseSha);
  const events = requireArray(record, 'events', 'stage').map((item, index) => parseEvent(item, index));
  const eventIds = new Set<string>();
  for (const event of events) {
    if (eventIds.has(event.eventId)) {
      fail(`stage has duplicate eventId "${event.eventId}".`);
    }
    eventIds.add(event.eventId);
  }
  return {
    ...base,
    pipeline: requireString(record, 'pipeline', 'stage'),
    stage,
    attemptId,
    changeId,
    taskId,
    archiveTaskId,
    runId,
    retryCount,
    baseSha,
    events,
  };
}

export function validateReceipt(value: unknown): ReceiptRecord {
  const record = requireRecord(value, 'receipt');
  const base = assertFormatAndProject(record, 'receipt');
  const leaks = collectSecretLeaks(record);
  if (leaks.length > 0) {
    fail(`receipt contains unredacted secret-like values at ${leaks.join(', ')}.`);
  }
  const runId = requireString(record, 'runId', 'receipt');
  assertRunId(runId);
  const status = requireString(record, 'status', 'receipt');
  if (!['started', 'succeeded', 'failed', 'timeout'].includes(status)) {
    fail(`receipt.status "${status}" is invalid.`);
  }
  const receipt: ReceiptRecord = {
    ...base,
    runId,
    opId: requireString(record, 'opId', 'receipt'),
    tool: requireString(record, 'tool', 'receipt'),
    inputs: requireArray(record, 'inputs', 'receipt').map((item, index) => {
      const input = requireRecord(item, `receipt.inputs[${index}]`);
      const parsed: { path?: string; contentId?: string } = {};
      const pathValue = optionalString(input, 'path', `receipt.inputs[${index}]`);
      if (pathValue !== undefined) parsed.path = assertPosixRelativePath(pathValue);
      const contentId = optionalString(input, 'contentId', `receipt.inputs[${index}]`);
      if (contentId !== undefined) parsed.contentId = contentId;
      return parsed;
    }),
    outputs: requireArray(record, 'outputs', 'receipt').map((item, index) => {
      const output = requireRecord(item, `receipt.outputs[${index}]`);
      const parsed: { path: string; contentId?: string } = {
        path: assertPosixRelativePath(requireString(output, 'path', `receipt.outputs[${index}]`)),
      };
      const contentId = optionalString(output, 'contentId', `receipt.outputs[${index}]`);
      if (contentId !== undefined) parsed.contentId = contentId;
      return parsed;
    }),
    status: status as ReceiptRecord['status'],
  };
  const provider = optionalString(record, 'provider', 'receipt');
  if (provider !== undefined) receipt.provider = provider;
  const account = optionalString(record, 'account', 'receipt');
  if (account !== undefined) receipt.account = account;
  if (record.cost !== undefined) {
    const cost = requireRecord(record.cost, 'receipt.cost');
    const costStatus = requireString(cost, 'status', 'receipt.cost');
    if (!['known', 'unknown', 'unsettled'].includes(costStatus)) {
      fail(`receipt.cost.status "${costStatus}" is invalid.`);
    }
    if (costStatus === 'unknown' && cost.amountMillionths === 0) {
      fail('receipt.cost with unknown status must not record amount 0.');
    }
    receipt.cost = {
      status: costStatus as NonNullable<ReceiptRecord['cost']>['status'],
    };
    if (cost.amountMillionths !== undefined) {
      receipt.cost.amountMillionths = requireNumber(cost, 'amountMillionths', 'receipt.cost');
    }
    const currency = optionalString(cost, 'currency', 'receipt.cost');
    if (currency !== undefined) receipt.cost.currency = currency;
    const transactionId = optionalString(cost, 'transactionId', 'receipt.cost');
    if (transactionId !== undefined) receipt.cost.transactionId = transactionId;
  }
  return receipt;
}

export function validateReleaseBody(value: unknown): ReleaseBody {
  const record = requireRecord(value, 'release');
  if (record.format !== CONTRACT_FORMAT) {
    fail('release.format must be 1.');
  }
  const projectId = requireString(record, 'projectId', 'release');
  assertProjectId(projectId);
  const releaseId = requireString(record, 'releaseId', 'release');
  assertReleaseId(releaseId);
  const snapshotSha = requireString(record, 'snapshotSha', 'release');
  assertGitCommitSha(snapshotSha);
  const attemptId = requireString(record, 'attemptId', 'release');
  assertAttemptId(attemptId);
  const finalSha256 = requireString(record, 'finalSha256', 'release');
  assertSha256Hex(finalSha256);
  const out: ReleaseBody = {
    format: 1,
    projectId,
    releaseId,
    requestId: requireString(record, 'requestId', 'release'),
    attemptId,
    snapshotSha,
    finalPath: assertPosixRelativePath(requireString(record, 'finalPath', 'release')),
    finalSha256,
    bundleDigest: requireString(record, 'bundleDigest', 'release'),
    approvalRef: requireString(record, 'approvalRef', 'release'),
    createdAt: requireString(record, 'createdAt', 'release'),
  };
  if (typeof record.sourceReleaseId === 'string') {
    out.sourceReleaseId = record.sourceReleaseId;
  }
  if (record.approval && typeof record.approval === 'object' && !Array.isArray(record.approval)) {
    out.approval = record.approval as ReleaseBody['approval'];
  }
  if (record.remix && typeof record.remix === 'object' && !Array.isArray(record.remix)) {
    const rm = record.remix as Record<string, unknown>;
    if (
      typeof rm.planId === 'string' &&
      typeof rm.planDigest === 'string' &&
      typeof rm.resultId === 'string' &&
      typeof rm.recordPath === 'string' &&
      typeof rm.resultPath === 'string'
    ) {
      out.remix = {
        planId: rm.planId,
        planDigest: rm.planDigest,
        resultId: rm.resultId,
        recordPath: rm.recordPath,
        resultPath: rm.resultPath,
      };
    }
  }
  return out;
}

export function validateQueryResult(value: unknown): QueryResult {
  const record = requireRecord(value, 'query');
  if (record.format !== CONTRACT_FORMAT) {
    fail('query.format must be 1.');
  }
  const projectId = requireString(record, 'projectId', 'query');
  assertProjectId(projectId);
  const snapshotSha = requireString(record, 'snapshotSha', 'query');
  assertGitCommitSha(snapshotSha);
  const items = requireArray(record, 'items', 'query').map((item, index) => {
    const label = `query.items[${index}]`;
    const row = requireRecord(item, label);
    const availability = requireString(row, 'availability', label);
    if (!['present', 'missing', 'pointer-only', 'unknown'].includes(availability)) {
      fail(`${label}.availability "${availability}" is invalid.`);
    }
    const parsed: QueryResult['items'][number] = {
      id: requireString(row, 'id', label),
      kind: requireString(row, 'kind', label),
      availability: availability as QueryResult['items'][number]['availability'],
    };
    const pathValue = optionalString(row, 'path', label);
    if (pathValue !== undefined) parsed.path = assertPosixRelativePath(pathValue);
    const contentId = optionalString(row, 'contentId', label);
    if (contentId !== undefined) parsed.contentId = contentId;
    const stage = optionalString(row, 'stage', label);
    if (stage !== undefined) parsed.stage = stage;
    const logicalSceneId = optionalString(row, 'logicalSceneId', label);
    if (logicalSceneId !== undefined) parsed.logicalSceneId = logicalSceneId;
    const role = optionalString(row, 'role', label);
    if (role !== undefined) parsed.role = role;
    return parsed;
  });
  const relations = requireArray(record, 'relations', 'query').map((item, index) => {
    const label = `query.relations[${index}]`;
    const row = requireRecord(item, label);
    const evidenceSha = requireString(row, 'evidenceSha', label);
    assertGitCommitSha(evidenceSha);
    const parsed: QueryResult['relations'][number] = {
      type: requireString(row, 'type', label),
      fromEventId: requireString(row, 'fromEventId', label),
      toEventId: requireString(row, 'toEventId', label),
      evidenceSha,
      current: requireBoolean(row, 'current', label),
    };
    const evidencePath = optionalString(row, 'evidencePath', label);
    if (evidencePath !== undefined) parsed.evidencePath = assertPosixRelativePath(evidencePath);
    const evidencePointer = optionalString(row, 'evidencePointer', label);
    if (evidencePointer !== undefined) {
      parseJsonPointer(evidencePointer);
      parsed.evidencePointer = evidencePointer;
    }
    return parsed;
  });
  const issues = requireArray(record, 'issues', 'query').map((item, index) => {
    const label = `query.issues[${index}]`;
    const row = requireRecord(item, label);
    const parsed: QueryResult['issues'][number] = {
      code: requireString(row, 'code', label),
      message: requireString(row, 'message', label),
    };
    const pathValue = optionalString(row, 'path', label);
    if (pathValue !== undefined) parsed.path = assertPosixRelativePath(pathValue);
    return parsed;
  });
  return {
    format: 1,
    projectId,
    snapshotSha,
    items,
    relations,
    issues,
  };
}

export function validateContractRecord(kind: ContractRecordKind, value: unknown): unknown {
  switch (kind) {
    case 'authorization':
      return validateAuthorization(value);
    case 'attempt':
      return validateAttempt(value);
    case 'change':
      return validateChange(value);
    case 'identity':
      return validateIdentity(value);
    case 'stage':
      return validateStageRecord(value);
    case 'receipt':
      return validateReceipt(value);
    case 'release':
      return validateReleaseBody(value);
    case 'query':
      return validateQueryResult(value);
    default: {
      const exhaustive: never = kind;
      fail(`Unknown contract record kind: ${String(exhaustive)}`);
    }
  }
}

export function inferContractKind(relPath: string): ContractRecordKind | null {
  const normalized = relPath.replaceAll('\\', '/');
  if (normalized.includes('/authorizations/') || normalized.startsWith('authorizations/')) {
    return 'authorization';
  }
  if (normalized.includes('/attempts/') || normalized.startsWith('attempts/')) {
    return 'attempt';
  }
  if (normalized.includes('/changes/') || normalized.startsWith('changes/')) {
    return 'change';
  }
  if (normalized.includes('/identity/') || normalized.startsWith('identity/')) {
    return 'identity';
  }
  if (normalized.includes('/stages/') || normalized.startsWith('stages/')) {
    return 'stage';
  }
  if (normalized.includes('/receipts/') || normalized.startsWith('receipts/')) {
    return 'receipt';
  }
  if (
    normalized.includes('/releases/') ||
    normalized.startsWith('releases/') ||
    /(^|\/)release-[^/]+\.json$/.test(normalized)
  ) {
    return 'release';
  }
  if (
    normalized.endsWith('query-result.json') ||
    normalized.includes('/query/') ||
    /(^|\/)query-[^/]+\.json$/.test(normalized)
  ) {
    return 'query';
  }
  return null;
}

export function assertNoSelfSha(value: unknown, sha: string): void {
  const serialized = JSON.stringify(value);
  if (serialized.includes(sha)) {
    fail(`Record must not contain its own snapshot SHA ${sha}.`);
  }
}

export { isRecord };
