#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSafeFailureDiagnostic,
  formatSafeFailureSummary,
  writeLastFailureDiagnostic,
} from './diagnostics.js';
import { VideoFlowError } from './errors.js';
import { redactUserPath } from './local-isolation.js';
import { runLocalSmoke, type LocalSmokeDeps, type LocalSmokeReport } from './local-smoke.js';
import { resolveThroughExistingAncestor } from './paths.js';

export interface SmokeCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function parseReportArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--report' && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (arg?.startsWith('--report=')) {
      return arg.slice('--report='.length);
    }
  }
  return undefined;
}

function sanitizeReport(
  report: LocalSmokeReport,
  reportPath: string,
  home = os.homedir(),
): Record<string, unknown> {
  return {
    toolVersions: {
      codex: redactUserPath(report.toolVersions.codex, home),
      ollama: redactUserPath(report.toolVersions.ollama, home),
      ffmpeg: redactUserPath(report.toolVersions.ffmpeg, home),
      ffprobe: redactUserPath(report.toolVersions.ffprobe, home),
    },
    isolation: {
      networkIsolation: {
        confirmed: report.isolation.networkIsolation.confirmed,
        detail: redactUserPath(report.isolation.networkIsolation.detail, home),
      },
      listenerOwnership: {
        confirmed: report.isolation.listenerOwnership.confirmed,
        pid: report.isolation.listenerOwnership.pid,
        address: report.isolation.listenerOwnership.address,
        detail: redactUserPath(report.isolation.listenerOwnership.detail, home),
      },
      localWeights: {
        confirmed: report.isolation.localWeights.confirmed,
        model: report.isolation.localWeights.model,
        digest: report.isolation.localWeights.digest,
        detail: redactUserPath(report.isolation.localWeights.detail, home),
      },
      cloudDisabled: {
        confirmed: report.isolation.cloudDisabled.confirmed,
        detail: redactUserPath(report.isolation.cloudDisabled.detail, home),
      },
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
    decodeExitCode: report.decodeExitCode,
    reportPath: redactUserPath(reportPath, home),
  };
}

export async function runSmokeCli(
  argv: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
  deps?: LocalSmokeDeps,
): Promise<SmokeCliResult> {
  const requestedReport = parseReportArg(argv);
  const stamp = `${Date.now()}-${process.pid}`;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `vf-smoke-${stamp}-`));
  const projectDir = path.join(workDir, 'project');
  const fixtureDir = path.join(workDir, 'fixtures');
  const reportPath = requestedReport
    ? path.resolve(requestedReport)
    : path.join(workDir, 'smoke-report.json');
  let keepWorkDir = false;
  try {
    const report = await runLocalSmoke({
      projectDir,
      fixtureDir,
      workDir,
      pathEnv: env.PATH ?? '',
      homeDir: env.HOME ?? os.homedir(),
      deps,
    });
    const body = `${JSON.stringify(sanitizeReport(report, reportPath, env.HOME ?? os.homedir()), null, 2)}\n`;
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, body, 'utf8');
    if (!requestedReport) {
      keepWorkDir = true;
      for (const rawName of ['agent-output.json', 'codex-home', 'ollama-home', 'home', 'tmp']) {
        fs.rmSync(path.join(workDir, rawName), { recursive: true, force: true });
      }
    }
    return { exitCode: 0, stdout: body, stderr: '' };
  } catch (err) {
    const diagnostic = buildSafeFailureDiagnostic(err);
    if (fs.existsSync(projectDir)) {
      try {
        writeLastFailureDiagnostic(projectDir, diagnostic);
      } catch {
        // Best-effort diagnostic write before cleanup.
      }
    }
    const summary = formatSafeFailureSummary(diagnostic);
    const exitCode = err instanceof VideoFlowError ? err.exitCode : 1;
    return { exitCode, stdout: '', stderr: summary };
  } finally {
    if (!keepWorkDir) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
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
