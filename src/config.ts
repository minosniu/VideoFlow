import fs from 'node:fs';
import path from 'node:path';
import { ConfigError } from './errors.js';
import type { ApprovalConfig, ApprovalMode, OpenMontageConfig, VideoFlowConfig } from './types.js';

export const DEFAULT_CONFIG: VideoFlowConfig = {};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseConfig(value: unknown, source = 'config'): VideoFlowConfig {
  if (!isRecord(value)) {
    throw new ConfigError(`${source} must be a JSON object.`);
  }

  let openmontage: OpenMontageConfig | undefined;
  if (value.openmontage !== undefined) {
    if (!isRecord(value.openmontage)) {
      throw new ConfigError(`${source} "openmontage" must be an object.`);
    }
    if (value.openmontage.dir !== undefined) {
      if (typeof value.openmontage.dir !== 'string' || value.openmontage.dir.trim().length === 0) {
        throw new ConfigError(`${source} "openmontage.dir" must be a non-empty string.`);
      }
      openmontage = { dir: value.openmontage.dir.trim() };
    } else {
      openmontage = {};
    }
  }

  let approval: ApprovalConfig | undefined;
  if (value.approval !== undefined) {
    if (!isRecord(value.approval)) {
      throw new ConfigError(`${source} "approval" must be an object.`);
    }
    if (value.approval.mode !== undefined) {
      if (value.approval.mode !== 'issuer' && value.approval.mode !== 'direct') {
        throw new ConfigError(`${source} "approval.mode" must be "issuer" or "direct".`);
      }
      approval = { mode: value.approval.mode };
    } else {
      approval = {};
    }
  }

  return {
    ...(openmontage !== undefined ? { openmontage } : {}),
    ...(approval !== undefined ? { approval } : {}),
  };
}

export function resolveApprovalMode(homeDir: string, env?: NodeJS.ProcessEnv): ApprovalMode {
  const cfg = loadConfig(homeDir);
  const configured: ApprovalMode = cfg.approval?.mode ?? 'issuer';
  const envMode = (env ?? process.env).VF_APPROVAL_MODE?.trim();
  // Environment may only tighten to 'issuer', never loosen 'issuer' to 'direct'
  if (envMode === 'issuer') {
    return 'issuer';
  }
  return configured;
}

export function loadConfig(homeDir: string): VideoFlowConfig {
  const configPath = path.join(homeDir, 'config.json');
  if (!fs.existsSync(configPath)) {
    return structuredClone(DEFAULT_CONFIG);
  }

  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (cause) {
    throw new ConfigError(`Cannot read ${configPath}.`, { cause });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (cause) {
    throw new ConfigError(`Cannot parse ${configPath} as JSON.`, { cause });
  }
  return parseConfig(parsed, configPath);
}
