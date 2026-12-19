import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli, type CliResult } from '../../src/cli.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function findVfRoot(start: string): string {
  let current = start;
  while (true) {
    if (
      fs.existsSync(path.join(current, 'package.json')) &&
      fs.existsSync(path.join(current, 'src', 'cli.ts'))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`VideoFlow root not found from ${start}`);
    }
    current = parent;
  }
}

export const VF_ROOT = findVfRoot(TEST_DIR);
const WORKDIR = path.resolve(VF_ROOT, '..');
const ISOLATED_LFS = path.join(WORKDIR, 'p0-0', 'tools', 'git-lfs-3.8.1');

export function testEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const pathEnv = [ISOLATED_LFS, extra.PATH ?? process.env.PATH ?? ''].join(path.delimiter);
  return {
    ...process.env,
    ...extra,
    PATH: pathEnv,
    VF_OM_REVISION: extra.VF_OM_REVISION ?? 'f8caaff1a75e4ebd231748890d311dd7bed89e41',
    VF_OM_MANIFEST_DIGEST: extra.VF_OM_MANIFEST_DIGEST ?? 'b'.repeat(64),
  };
}

export interface TempProject {
  root: string;
  homeDir: string;
  repoDir: string;
  projectId: string;
  env: NodeJS.ProcessEnv;
}

export function makeTempProject(projectId = 'sky-blue'): TempProject {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-p02-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'project');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  return { root, homeDir, repoDir, projectId, env: testEnv() };
}

export async function vf(
  project: TempProject,
  args: string[],
): Promise<CliResult> {
  return runCli(args, {
    homeDir: project.homeDir,
    repoDir: VF_ROOT,
    env: project.env,
    pathEnv: project.env.PATH,
  });
}

export function writeCheckpoint(
  repoDir: string,
  projectId: string,
  stage: string,
  status: 'completed' | 'awaiting_human' = 'completed',
  humanApproved = true,
): void {
  const gated = ['proposal', 'script', 'scene_plan', 'assets', 'publish'].includes(stage);
  fs.writeFileSync(
    path.join(repoDir, `checkpoint_${stage}.json`),
    `${JSON.stringify(
      {
        version: '1.0',
        project_id: projectId,
        pipeline_type: 'animated-explainer',
        stage,
        status,
        timestamp: '2026-12-19T00:00:00Z',
        checkpoint_policy: 'guided',
        human_approval_required: gated,
        human_approved: gated ? humanApproved : false,
        artifacts: {},
      },
      null,
      2,
    )}\n`,
  );
}

export function writeBytes(repoDir: string, rel: string, bytes: Buffer | string): void {
  const abs = path.join(repoDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, bytes);
}

export function git(repoDir: string, args: string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync('git', args, { cwd: repoDir, env, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

export function writeApprovalPolicy(
  repoDir: string,
  projectId: string,
  selected = 'preauth',
): void {
  fs.writeFileSync(
    path.join(repoDir, 'decision_log.json'),
    `${JSON.stringify(
      {
        version: '1.0',
        project_id: projectId,
        decisions: [
          {
            decision_id: 'd-approval-001',
            stage: 'proposal',
            category: 'approval_policy',
            subject: 'Full-run production authorization',
            options_considered: [
              {
                option_id: 'preauth',
                label: 'Authorize the confirmed plan and local release',
                score: 1,
                reason: 'Creator authorized the confirmed plan',
              },
              {
                option_id: 'continue_only',
                label: 'Generic continue',
                score: 0,
                reason: 'A generic continue is not full-run authorization',
                rejected_because: 'Does not cover later gates',
              },
            ],
            selected,
            reason: 'Record the creator authorization before gated stages complete',
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
}

export async function initReadyProject(project: TempProject): Promise<string> {
  const init = await vf(project, [
    'project',
    'init',
    '--repo',
    project.repoDir,
    '--project',
    project.projectId,
    '--issue',
    'ISSUE-108',
    '--json',
  ]);
  if (init.exitCode !== 0) {
    throw new Error(init.stderr);
  }
  writeApprovalPolicy(project.repoDir, project.projectId);
  const payload = JSON.parse(init.stdout) as { attemptSha: string };
  return payload.attemptSha;
}
