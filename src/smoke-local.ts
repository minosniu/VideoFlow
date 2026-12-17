#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VideoFlowError } from './errors.js';
import { redactUserPath } from './local-isolation.js';
import { runLocalSmoke, type LocalSmokeDeps, type LocalSmokeReport } from './local-smoke.js';
import { resolveThroughExistingAncestor } from './paths.js';

export interface SmokeCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function sanitizeReport(report: LocalSmokeReport, home = os.homedir()): Record<string, unknown> {
  return {
    isolation: {
      networkIsolation: report.isolation.networkIsolation,
      listenerOwnership: {
        confirmed: report.isolation.listenerOwnership.confirmed,
        pid: report.isolation.listenerOwnership.pid,
        address: report.isolation.listenerOwnership.address,
        detail: redactUserPath(report.isolation.listenerOwnership.detail, home),
      },
      localWeights: {
        confirmed: report.isolation.localWeights.confirmed,
        model: report.isolation.localWeights.model,
        digestPrefix: report.isolation.localWeights.digest
          ? `${report.isolation.localWeights.digest.slice(0, 12)}…`
          : undefined,
        detail: redactUserPath(report.isolation.localWeights.detail, home),
      },
      cloudDisabled: report.isolation.cloudDisabled,
    },
    agentExitCode: report.agentExitCode,
    aborted: report.aborted,
    stdoutBytes: report.stdoutBytes,
    stderrBytes: report.stderrBytes,
    sceneCount: report.sceneCount,
    assetIds: report.assetIds,
    totalDurationMs: report.totalDurationMs,
    output: report.output,
    probe: report.probe,
    decodeOk: report.decodeOk,
  };
}

export async function runSmokeCli(
  argv: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
  deps?: LocalSmokeDeps,
): Promise<SmokeCliResult> {
  void argv;
  const stamp = `${Date.now()}-${process.pid}`;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `vf-smoke-${stamp}-`));
  const projectDir = path.join(workDir, 'project');
  const fixtureDir = path.join(workDir, 'fixtures');
  try {
    const report = await runLocalSmoke({
      projectDir,
      fixtureDir,
      workDir,
      pathEnv: env.PATH ?? '',
      homeDir: env.HOME ?? os.homedir(),
      deps,
    });
    const body = `${JSON.stringify(sanitizeReport(report), null, 2)}\n`;
    return { exitCode: 0, stdout: body, stderr: '' };
  } catch (err) {
    if (err instanceof VideoFlowError) {
      return { exitCode: err.exitCode, stdout: '', stderr: `${err.message}\n` };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { exitCode: 1, stdout: '', stderr: `${message}\n` };
  }
}

export function isDirectRun(
  entry = process.argv[1],
  selfPath = fileURLToPath(import.meta.url),
): boolean {
  if (!entry) {
    return false;
  }
  return (
    resolveThroughExistingAncestor(entry) ===
    resolveThroughExistingAncestor(selfPath)
  );
}

if (isDirectRun()) {
  const result = await runSmokeCli(process.argv.slice(2), process.env);
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}
