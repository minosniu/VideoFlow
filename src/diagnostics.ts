import fs from 'node:fs';
import path from 'node:path';
import {
  ConfigError,
  MissingOutputsError,
  ProjectExistsError,
  SmokeAgentError,
  SmokeMediaError,
  SmokePreflightError,
  SmokeScriptError,
  VideoFlowError,
} from './errors.js';

export type FailureReasonCategory =
  | 'config'
  | 'isolation'
  | 'agent'
  | 'invalid_model_output'
  | 'missing_asset'
  | 'media'
  | 'validation'
  | 'internal';

export interface SafeFailureDiagnostic {
  stage: string;
  code: string;
  reasonCategory: FailureReasonCategory;
  path?: string;
  field?: string;
  offset?: number;
  fix: string;
}

export interface DiagnosticDetail {
  stage?: string;
  reasonCategory?: FailureReasonCategory;
  path?: string;
  field?: string;
  offset?: number;
  fix?: string;
}

export const LAST_FAILURE_REL = '.vf/diagnostics/last-failure.json';

const SAFE_REL_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const SAFE_FIELD_RE = /^[A-Za-z0-9_[\].-]+$/;

export function sanitizeRelativePath(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = raw.replaceAll('\\', '/').replace(/^\.\//, '').trim();
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    normalized.includes('..') ||
    /^[A-Za-z]:/.test(normalized) ||
    !SAFE_REL_PATH_RE.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

export function sanitizeFieldName(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 80 || !SAFE_FIELD_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function extractJsonOffset(cause: unknown): number | undefined {
  if (!(cause instanceof Error)) {
    return undefined;
  }
  const match = /position\s+(\d+)/i.exec(cause.message);
  if (!match?.[1]) {
    return undefined;
  }
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num >= 0 ? num : undefined;
}

function defaultFixForCategory(category: FailureReasonCategory): string {
  switch (category) {
    case 'config':
      return 'Install any missing tool (codex, ollama, ffmpeg, ffprobe, say) and check local configuration, then retry.';
    case 'isolation':
      return 'Verify loopback-only Ollama listener ownership, local model digest, proxy bypass, and cloud-off settings.';
    case 'agent':
      return 'Confirm local Codex/Ollama is healthy and exits 0 without external network access.';
    case 'invalid_model_output':
      return 'Ensure the local model outputs strict JSON matching the scene schema with at least 3 distinct scenes.';
    case 'missing_asset':
      return 'Ensure all referenced image, audio, and subtitle files exist inside the project directory.';
    case 'media':
      return 'Verify FFmpeg supports libx264, aac, and subtitles (ffmpeg-full on macOS), and re-run render.';
    case 'validation':
      return 'Fix the invalid CLI arguments or project path collision and retry.';
    case 'internal':
      return 'Inspect the stage state and retry after resolving the local environment error.';
  }
}

function classifyError(err: unknown): {
  code: string;
  reasonCategory: FailureReasonCategory;
  defaultStage: string;
  path?: string;
  field?: string;
  offset?: number;
  fix?: string;
} {
  if (err instanceof SmokePreflightError) {
    const msg = err.message.toLowerCase();
    const isIsolation =
      msg.includes('isolation') ||
      msg.includes('listener') ||
      msg.includes('cloud') ||
      msg.includes('secret') ||
      msg.includes('digest') ||
      msg.includes('loopback');
    return {
      code: err.code,
      reasonCategory: isIsolation ? 'isolation' : 'config',
      defaultStage: 'preflight',
    };
  }
  if (err instanceof SmokeAgentError) {
    return {
      code: err.code,
      reasonCategory: 'agent',
      defaultStage: 'script',
    };
  }
  if (err instanceof SmokeScriptError) {
    return {
      code: err.code,
      reasonCategory: 'invalid_model_output',
      defaultStage: 'script',
      offset: extractJsonOffset(err.cause),
    };
  }
  if (err instanceof SmokeMediaError) {
    const msg = err.message.toLowerCase();
    const isMissing = msg.includes('missing') || msg.includes('not found');
    return {
      code: err.code,
      reasonCategory: isMissing ? 'missing_asset' : 'media',
      defaultStage: 'render',
    };
  }
  if (err instanceof MissingOutputsError) {
    return {
      code: err.code,
      reasonCategory: 'missing_asset',
      defaultStage: err.stageId,
      path: sanitizeRelativePath(err.missing[0]),
    };
  }
  if (err instanceof ConfigError) {
    return {
      code: err.code,
      reasonCategory: 'config',
      defaultStage: 'preflight',
    };
  }
  if (err instanceof ProjectExistsError) {
    return {
      code: err.code,
      reasonCategory: 'validation',
      defaultStage: 'init',
    };
  }
  if (err instanceof VideoFlowError) {
    return {
      code: err.code,
      reasonCategory: 'validation',
      defaultStage: 'preflight',
    };
  }
  return {
    code: 'INTERNAL_ERROR',
    reasonCategory: 'internal',
    defaultStage: 'unknown',
  };
}

export function buildSafeFailureDiagnostic(
  err: unknown,
  detail: DiagnosticDetail = {},
): SafeFailureDiagnostic {
  const classified = classifyError(err);
  const stage = detail.stage ?? classified.defaultStage;
  const reasonCategory = detail.reasonCategory ?? classified.reasonCategory;
  const safePath = sanitizeRelativePath(detail.path ?? classified.path);
  const safeField = sanitizeFieldName(detail.field ?? classified.field);
  const offset =
    detail.offset !== undefined && Number.isSafeInteger(detail.offset) && detail.offset >= 0
      ? detail.offset
      : classified.offset;
  const fix = detail.fix ?? classified.fix ?? defaultFixForCategory(reasonCategory);

  const diagnostic: SafeFailureDiagnostic = {
    stage,
    code: classified.code,
    reasonCategory,
    fix,
  };
  if (safePath !== undefined) {
    diagnostic.path = safePath;
  }
  if (safeField !== undefined) {
    diagnostic.field = safeField;
  }
  if (offset !== undefined) {
    diagnostic.offset = offset;
  }
  return diagnostic;
}

export function formatSafeFailureSummary(diagnostic: SafeFailureDiagnostic): string {
  const lines = [
    `Failure [stage=${diagnostic.stage} code=${diagnostic.code} category=${diagnostic.reasonCategory}]`,
  ];
  if (diagnostic.path !== undefined) {
    lines.push(`Path: ${diagnostic.path}`);
  }
  if (diagnostic.field !== undefined) {
    lines.push(`Field: ${diagnostic.field}`);
  }
  if (diagnostic.offset !== undefined) {
    lines.push(`Offset: ${diagnostic.offset}`);
  }
  lines.push(`Fix: ${diagnostic.fix}`);
  return `${lines.join('\n')}\n`;
}

export function writeLastFailureDiagnostic(
  projectDir: string,
  diagnostic: SafeFailureDiagnostic,
): string {
  const target = path.join(projectDir, LAST_FAILURE_REL);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(diagnostic, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target);
  return LAST_FAILURE_REL;
}
