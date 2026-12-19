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
