import fs from 'node:fs';
import path from 'node:path';
import { writeJsonDurable } from '../budget.js';
import {
  validateAttempt,
  validateAuthorization,
  validateChange,
} from '../contract/index.js';
import type { AuthorizationRecord } from '../contract/types.js';
import { BlockedError } from '../errors.js';
import {
  commitSnapshot,
  createBranch,
  currentBranch,
  headSha,
  prepareRepo,
  stagePaths,
} from '../git/index.js';
import { assertProjectId } from '../paths.js';
import { ensureProjectState, writeGeneration } from '../state/index.js';

export interface ProjectInitOptions {
  repoDir: string;
  homeDir: string;
  projectId: string;
  issueRef?: string;
  authorization?: AuthorizationRecord;
  omRevision?: string;
  manifestDigest?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ProjectInitResult {
  projectId: string;
  initSha: string;
  attemptSha: string;
  branch: string;
  generation: number;
}

function defaultAuthorization(projectId: string, issueRef: string): AuthorizationRecord {
  return {
    format: 1,
    projectId,
    authorizationId: 'auth-001',
    issueRef,
    authorizedBy: 'creator',
    planVersion: 'plan-1',
    scope: [
      'research',
      'proposal',
      'script',
      'scene_plan',
      'assets',
      'edit',
      'compose',
      'publish',
    ],
    providers: ['local-ffmpeg'],
    budgetUsd: 0,
    localRelease: true,
    createdAt: new Date().toISOString(),
  };
}

export function initProject(options: ProjectInitOptions): ProjectInitResult {
  assertProjectId(options.projectId);
  fs.mkdirSync(options.repoDir, { recursive: true });
  if (fs.existsSync(path.join(options.repoDir, '.git'))) {
    throw new BlockedError(
      'PROJECT_EXISTS',
      [options.repoDir],
      `BLOCKED PROJECT_EXISTS: ${options.repoDir} is already a Git repository`,
    );
  }

  prepareRepo(options.repoDir, options.env);
  const issueRef = options.issueRef ?? 'ISSUE-local';
  const authorization = validateAuthorization(
    options.authorization ?? defaultAuthorization(options.projectId, issueRef),
  );
  writeJsonDurable(
    path.join(options.repoDir, 'videoflow', 'authorizations', `${authorization.authorizationId}.json`),
    authorization,
  );

  const initPaths = ['.gitattributes', '.gitignore', `videoflow/authorizations/${authorization.authorizationId}.json`];
  if (fs.existsSync(path.join(options.repoDir, 'project.json'))) {
    initPaths.push('project.json');
  }
  stagePaths(options.repoDir, initPaths, options.env);
  const initSha = commitSnapshot(
    options.repoDir,
    'Initialize project snapshot',
    {
      'Multica-Issue': issueRef,
      'OM-Pipeline': 'animated-explainer',
      'OM-Revision': options.omRevision ?? '0'.repeat(40),
      'OM-Manifest-Digest': options.manifestDigest ?? '0'.repeat(64),
    },
    options.env,
  );

  createBranch(options.repoDir, 'attempt/first-cut', options.env);
  const createdAt = new Date().toISOString();
  const attempt = validateAttempt({
    format: 1,
    projectId: options.projectId,
    attemptId: 'first-cut',
    branch: 'attempt/first-cut',
    startSha: initSha,
    issueRef,
    createdAt,
  });
  const change = validateChange({
    format: 1,
    projectId: options.projectId,
    changeId: 'initial-production',
    attemptId: 'first-cut',
    startSha: initSha,
    authorizationId: authorization.authorizationId,
    objectScope: [],
    dependsOn: [],
    planSummary: 'Initial production',
    createdAt,
  });
  writeJsonDurable(path.join(options.repoDir, 'videoflow', 'attempts', 'first-cut.json'), attempt);
  writeJsonDurable(
    path.join(options.repoDir, 'videoflow', 'changes', 'initial-production.json'),
    change,
  );
  stagePaths(
    options.repoDir,
    ['videoflow/attempts/first-cut.json', 'videoflow/changes/initial-production.json'],
    options.env,
  );
  const attemptSha = commitSnapshot(
    options.repoDir,
    'Start attempt first-cut',
    {
      'VF-Attempt': 'first-cut',
      'VF-Change': 'initial-production',
      'Multica-Issue': issueRef,
      'OM-Pipeline': 'animated-explainer',
      'OM-Revision': options.omRevision ?? '0'.repeat(40),
      'OM-Manifest-Digest': options.manifestDigest ?? '0'.repeat(64),
    },
    options.env,
  );

  ensureProjectState(options.homeDir, options.projectId);
  writeGeneration(options.homeDir, options.projectId, 1);

  return {
    projectId: options.projectId,
    initSha,
    attemptSha,
    branch: currentBranch(options.repoDir, options.env),
    generation: 1,
  };
}

export function readHead(repoDir: string, env?: NodeJS.ProcessEnv): string {
  return headSha(repoDir, env);
}
