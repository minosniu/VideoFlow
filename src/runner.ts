import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentProfile, WorkflowSpec, WorkflowStage } from './types.js';
import { AgentCliError } from './errors.js';

export const ASSET_REUSE_RULE =
  '工作区中已存在的素材为已保留产物，直接复用且禁止无故覆盖；缺失的素材按本阶段要求生成';

export const DEFAULT_KILL_TIMEOUT_MS = 2_000;

export interface BuildStagePromptInput {
  workflow: WorkflowSpec;
  stage: WorkflowStage;
  existingAssets: string[];
  userInstruction: string;
  openmontageDir?: string;
  projectDir?: string;
}

export interface AgentChunk {
  stream: 'stdout' | 'stderr';
  text: string;
}

export interface RunAgentCliOptions {
  profile: AgentProfile;
  projectDir: string;
  prompt: string;
  signal?: AbortSignal;
  onChunk?: (chunk: AgentChunk) => void;
  killTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  idleTimeoutMs?: number;
}

export interface RunAgentCliResult {
  exitCode: number | null;
  aborted: boolean;
  timedOut?: boolean;
  durationMs: number;
}

function walkFiles(root: string): string[] {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(root);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory()) {
    return [];
  }
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) {
      continue;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (ent.isFile()) {
        const rel = path.relative(root, abs).split(path.sep).join('/');
        if (rel.length > 0 && !rel.startsWith('..')) {
          out.push(rel);
        }
      }
    }
  }
  return out.sort();
}

export function listExistingAssets(projectDir: string): string[] {
  const assets: string[] = [];
  for (const top of ['assets', 'renders'] as const) {
    const prefix = `${top}/`;
    for (const rel of walkFiles(path.join(projectDir, top))) {
      assets.push(`${prefix}${rel}`);
    }
  }
  return assets.sort();
}

function formatList(items: string[]): string {
  if (items.length === 0) {
    return '(none)';
  }
  return items.map((item) => `- ${item}`).join('\n');
}

export function buildStagePrompt(input: BuildStagePromptInput): string {
  const { workflow, stage, existingAssets, userInstruction, openmontageDir, projectDir } = input;
  const assets = [...existingAssets].sort();
  const tools =
    stage.contract.tools.length > 0 ? stage.contract.tools.join(', ') : '(none)';
  const instructions = stage.instructions.trim().length > 0
    ? stage.instructions.trim()
    : '(none)';
  const constraints = stage.constraints.trim().length > 0
    ? stage.constraints.trim()
    : '(none)';
  const instruction = userInstruction.trim().length > 0
    ? userInstruction.trim()
    : '(none)';

  if (workflow.runtime === 'openmontage') {
    const omDir = openmontageDir ? path.resolve(openmontageDir) : '(OPENMONTAGE_DIR)';
    const projDir = projectDir ? path.resolve(projectDir) : '(VIDEOFLOW_PROJECT_DIR)';
    const skillAbs = stage.contract.skill
      ? path.resolve(omDir, stage.contract.skill)
      : '(none)';
    const nativeStage = stage.contract.openmontage_stage ?? stage.id;
    const pipelineName = workflow.openmontage_pipeline ?? 'animated-explainer';

    return [
      `# OpenMontage Stage: ${stage.id} (native: ${nativeStage})`,
      '',
      `Pipeline: ${pipelineName} | Workflow: ${workflow.id}`,
      `OpenMontage Dir: ${omDir}`,
      `Skill File (READ FIRST): ${skillAbs}`,
      `Project Workspace (cwd): ${projDir}`,
      `EP & Review Guide: ${path.resolve(omDir, 'AGENT_GUIDE.md')}`,
      '',
      '## Required Outputs (exact paths inside Project Workspace)',
      formatList(stage.contract.outputs),
      '',
      `## Tools: ${tools}`,
      '',
      '## Instructions',
      instructions,
      '',
      '## Rules',
      '- Execute ONLY the current stage. Do NOT advance to the next stage or self-approve human gates.',
      '- Reuse existing workspace assets; generate only missing items.',
      `- ${ASSET_REUSE_RULE}`,
      ...(constraints !== '(none)' ? [constraints] : []),
      '',
      '## Existing workspace assets',
      formatList(assets),
      '',
      '## User instruction',
      instruction,
      '',
    ].join('\n');
  }

  return [
    `# Stage: ${stage.id}`,
    '',
    `Workflow: ${workflow.id} (${workflow.name})`,
    '',
    '## Contract',
    `- outputs: ${stage.contract.outputs.join(', ')}`,
    `- gate: ${stage.contract.gate}`,
    `- snapshot: ${stage.contract.snapshot ? 'true' : 'false'}`,
    `- tools: ${tools}`,
    '',
    '## Instructions',
    instructions,
    '',
    '## Constraints',
    constraints,
    '',
    '## Existing workspace assets',
    formatList(assets),
    '',
    '## Reuse rule',
    ASSET_REUSE_RULE,
    '',
    '## User instruction',
    instruction,
    '',
  ].join('\n');
}

function substitutePrompt(args: readonly string[], prompt: string): string[] {
  return args.map((arg) => arg.split('{{prompt}}').join(prompt));
}

function combineAbortSignals(
  user: AbortSignal | undefined,
  timeoutMs: number | undefined,
): { signal?: AbortSignal; cleanup: () => void } {
  const signals: AbortSignal[] = [];
  if (user) {
    signals.push(user);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined) {
    const controller = new AbortController();
    timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    signals.push(controller.signal);
  }
  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  };
  if (signals.length === 0) {
    return { cleanup };
  }
  if (signals.length === 1) {
    return { signal: signals[0], cleanup };
  }
  return { signal: AbortSignal.any(signals), cleanup };
}

export function runAgentCli(options: RunAgentCliOptions): Promise<RunAgentCliResult> {
  const started = Date.now();
  const killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
  const args = substitutePrompt(options.profile.args, options.prompt);

  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      aborted: true,
      timedOut: false,
      durationMs: Date.now() - started,
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let termTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let wallTimer: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn>;

    const useDetached = process.platform !== 'win32';
    try {
      child = spawn(options.profile.cmd, args, {
        cwd: options.projectDir,
        shell: false,
        detached: useDetached,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        ...(options.env !== undefined ? { env: options.env } : {}),
      });
    } catch (cause) {
      reject(
        new AgentCliError(
          `Failed to spawn agent CLI "${options.profile.cmd}".`,
          { cause },
        ),
      );
      return;
    }

    const groupAlive = (): boolean => {
      const pid = child.pid;
      if (pid === undefined) {
        return false;
      }
      if (process.platform === 'win32') {
        return !settled && child.exitCode === null && child.signalCode === null;
      }
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    const killGroup = (sig: NodeJS.Signals): void => {
      const pid = child.pid;
      if (pid === undefined) {
        return;
      }
      if (process.platform === 'win32') {
        if (sig === 'SIGKILL') {
          try {
            spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true });
          } catch {
            // ignore
          }
        }
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
        return;
      }
      try {
        process.kill(-pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    const onProcessExit = (): void => {
      if (groupAlive()) {
        killGroup('SIGKILL');
      }
    };
    process.once('exit', onProcessExit);

    const clearTimers = (): void => {
      if (termTimer !== undefined) clearTimeout(termTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (wallTimer !== undefined) clearTimeout(wallTimer);
      if (idleTimer !== undefined) clearTimeout(idleTimer);
    };

    const finish = (exitCode: number | null, err?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      process.removeListener('exit', onProcessExit);
      options.signal?.removeEventListener('abort', onUserAbort);
      if (err) {
        reject(
          err instanceof AgentCliError
            ? err
            : new AgentCliError(
                `Agent CLI "${options.profile.cmd}" failed.`,
                { cause: err },
              ),
        );
        return;
      }
      resolve({
        exitCode,
        aborted,
        timedOut,
        durationMs: Date.now() - started,
      });
    };

    const triggerStop = (isTimeout: boolean): void => {
      if (settled) {
        return;
      }
      if (isTimeout) {
        timedOut = true;
      }
      if (aborted) {
        return;
      }
      aborted = true;
      if (groupAlive()) {
        killGroup('SIGINT');
      }
      termTimer = setTimeout(() => {
        if (groupAlive()) {
          killGroup('SIGTERM');
        }
        killTimer = setTimeout(() => {
          if (groupAlive()) {
            killGroup('SIGKILL');
          }
          // After SIGKILL, destroy pipes so we never hang waiting for 'close'
          // if a grandchild had inherited stdio.
          child.stdout?.destroy();
          child.stderr?.destroy();
          if (!settled) {
            finish(child.exitCode);
          }
        }, killTimeoutMs);
      }, killTimeoutMs);
    };

    const onUserAbort = (): void => {
      triggerStop(false);
    };

    const resetIdleTimer = (): void => {
      if (options.idleTimeoutMs === undefined || settled) {
        return;
      }
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
      }
      idleTimer = setTimeout(() => {
        triggerStop(true);
      }, options.idleTimeoutMs);
    };

    if (options.timeoutMs !== undefined) {
      wallTimer = setTimeout(() => {
        triggerStop(true);
      }, options.timeoutMs);
    }
    resetIdleTimer();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (text: string) => {
      resetIdleTimer();
      options.onChunk?.({ stream: 'stdout', text });
    });
    child.stderr?.on('data', (text: string) => {
      resetIdleTimer();
      options.onChunk?.({ stream: 'stderr', text });
    });
    child.on('error', (cause) => {
      finish(
        null,
        new AgentCliError(
          `Failed to spawn agent CLI "${options.profile.cmd}".`,
          { cause },
        ),
      );
    });
    child.on('exit', (code) => {
      // If aborted/timedOut and the process group is already dead, finish promptly
      // without hanging on inherited stdio pipes.
      if (aborted && !groupAlive()) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code);
      }
    });
    child.on('close', (code) => {
      if (aborted && groupAlive()) {
        // Direct child exited & closed stdio, but a grandchild in the group is still alive;
        // let termTimer/killTimer finish escalating to SIGKILL before resolving.
        return;
      }
      finish(code);
    });

    if (options.signal) {
      options.signal.addEventListener('abort', onUserAbort, { once: true });
      if (options.signal.aborted) {
        onUserAbort();
      }
    }
  });
}
