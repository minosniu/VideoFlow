import fs from 'node:fs';
import path from 'node:path';
import { ConfigError } from './errors.js';
import type { OpenMontageConfig, VideoFlowConfig } from './types.js';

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

  return {
    ...(openmontage !== undefined ? { openmontage } : {}),
  };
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
