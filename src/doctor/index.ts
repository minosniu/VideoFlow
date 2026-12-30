import { makeLfsPolicy } from '../git/lfs-policy.js';
import {
  checkBlobsAndObjects,
  checkCoverage,
  checkLocks,
  checkRepo,
  checkTools,
  doctorEnv,
  doctorExitCode,
  loadDoctorTreeBlobs,
  parseGitVersion,
  type DoctorCheckResult,
  type DoctorContext,
  type DoctorOptions,
  type DoctorReport,
  type DoctorSummary,
} from './checks.js';

export type { DoctorCheckResult, DoctorContext, DoctorOptions, DoctorReport, DoctorSummary };
export { doctorExitCode, parseGitVersion };

function summarize(checks: DoctorCheckResult[]): DoctorSummary {
  const summary: DoctorSummary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) {
    summary[c.status] += 1;
  }
  return summary;
}

export function runDoctor(
  opts: DoctorOptions,
  deps?: { env?: NodeJS.ProcessEnv },
): DoctorReport {
  const env = doctorEnv(deps?.env ?? process.env);
  const policy = makeLfsPolicy({
    threshold: opts.lfsThreshold,
    extensions: opts.lfsExtensions,
  });

  const tools = checkTools(opts.repo, env);
  if (tools.gitMissing) {
    const skippedIds: Array<DoctorCheckResult['id']> = ['repo', 'locks', 'coverage', 'blobs', 'objects'];
    const checks: DoctorCheckResult[] = [
      tools.result,
      ...skippedIds.map((id) => ({
        id,
        status: 'skip' as const,
        message: 'Skipped because git is unavailable.',
        details: { reason: 'PREREQUISITE_FAILED' },
      })),
    ];
    const summary = summarize(checks);
    return { repo: opts.repo, checks, summary, ok: summary.fail === 0 };
  }

  const repo = checkRepo(opts.repo, env);
  if (!repo.info) {
    const skippedIds: Array<DoctorCheckResult['id']> = ['locks', 'coverage', 'blobs', 'objects'];
    const checks: DoctorCheckResult[] = [
      tools.result,
      repo.result,
      ...skippedIds.map((id) => ({
        id,
        status: 'skip' as const,
        message: 'Skipped because target path is not a valid repository.',
        details: { reason: 'PREREQUISITE_FAILED' },
      })),
    ];
    const summary = summarize(checks);
    return { repo: opts.repo, checks, summary, ok: summary.fail === 0 };
  }

  const ctx: DoctorContext = {
    ...repo.info,
    gitVersion: tools.gitVersion,
    env,
    policy,
    blobs: null,
  };
  ctx.blobs = loadDoctorTreeBlobs(ctx);

  const locks = checkLocks(ctx);
  const coverage = checkCoverage(ctx);
  const { blobs, objects } = checkBlobsAndObjects(ctx);

  const checks = [tools.result, repo.result, locks, coverage, blobs, objects];
  const summary = summarize(checks);
  return {
    repo: ctx.toplevel,
    checks,
    summary,
    ok: summary.fail === 0,
  };
}

export function renderDoctorText(report: DoctorReport): string {
  const lines: string[] = [];
  for (const check of report.checks) {
    lines.push(`${check.status} ${check.id}: ${check.message}`);
    const action = check.details.action;
    if (typeof action === 'string' && action.length > 0 && (check.status === 'warn' || check.status === 'fail')) {
      lines.push(`  next: ${action}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
