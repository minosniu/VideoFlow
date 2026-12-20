import path from 'node:path';
import { assertProjectId } from '../paths.js';

export function projectStateDir(homeDir: string, projectId: string): string {
  assertProjectId(projectId);
  return path.join(homeDir, 'projects', projectId);
}

export function lockPath(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'write.lock');
}

export function generationPath(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'generation.json');
}

export function tasksDir(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'tasks');
}

export function ledgerPath(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'ledger.json');
}

export function unsettledPath(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'unsettled.json');
}

export function reservationsPath(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'reservations.json');
}

export function attemptsDir(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'attempts');
}

export function attemptStatePath(homeDir: string, projectId: string, attemptId: string): string {
  return path.join(attemptsDir(homeDir, projectId), `${attemptId}.json`);
}

export function releaseRequestsDir(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'release-requests');
}

export function releaseRequestPath(homeDir: string, projectId: string, requestId: string): string {
  return path.join(releaseRequestsDir(homeDir, projectId), `${requestId}.json`);
}

export function workspaceDir(homeDir: string, projectId: string, attemptId: string): string {
  assertProjectId(projectId);
  return path.join(homeDir, 'workspaces', projectId, attemptId, projectId);
}

export function activeWorkspacePath(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'active-workspace.json');
}

export function opLogPath(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'op-log.jsonl');
}
