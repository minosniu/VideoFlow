import fs from 'node:fs';
import path from 'node:path';
import { ConfigError } from './errors.js';
import type { AgentProfile, OpenMontageConfig, VideoFlowConfig } from './types.js';

export const DEFAULT_CONFIG: VideoFlowConfig = {
  defaultAgent: 'claude',
  agents: {
    claude: { cmd: 'claude', args: ['-p', '{{prompt}}'] },
    codex: { cmd: 'codex', args: ['exec', '{{prompt}}'] },
    gemini: { cmd: 'gemini', args: ['-p', '{{prompt}}'] },
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAgentProfile(name: string, value: unknown): AgentProfile {
  if (!isRecord(value)) {
    throw new ConfigError(`Agent profile "${name}" must be an object.`);
  }
  if (typeof value.cmd !== 'string' || value.cmd.length === 0) {
    throw new ConfigError(
      `Agent profile "${name}" needs a non-empty "cmd" string.`,
    );
  }
  const args = value.args;
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string')) {
    throw new ConfigError(
      `Agent profile "${name}" needs an "args" array of strings.`,
    );
  }
  return { cmd: value.cmd, args };
}

export function parseConfig(value: unknown, source = 'config'): VideoFlowConfig {
  if (!isRecord(value)) {
    throw new ConfigError(`${source} must be a JSON object.`);
  }
  if (typeof value.defaultAgent !== 'string' || value.defaultAgent.length === 0) {
    throw new ConfigError(`${source} needs a non-empty "defaultAgent" string.`);
  }
  if (!isRecord(value.agents)) {
    throw new ConfigError(`${source} needs an "agents" object.`);
  }

  const agents: Record<string, AgentProfile> = {};
  for (const [name, profile] of Object.entries(value.agents)) {
    if (!name) {
      throw new ConfigError(`${source} has an empty agent name.`);
    }
    agents[name] = parseAgentProfile(name, profile);
  }

  if (Object.keys(agents).length === 0) {
    throw new ConfigError(`${source} must declare at least one agent profile.`);
  }
  if (!Object.hasOwn(agents, value.defaultAgent)) {
    throw new ConfigError(
      `${source} defaultAgent "${value.defaultAgent}" is not in agents.`,
    );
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
    defaultAgent: value.defaultAgent,
    ...(openmontage !== undefined ? { openmontage } : {}),
    agents,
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
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new ConfigError(`${configPath} is not valid JSON.`, { cause });
  }

  return parseConfig(parsed, configPath);
}
