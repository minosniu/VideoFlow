import { listTree, showFileAt } from '../../core/index.js';
import type { ArtifactStatus } from '../openmontage/index.js';

export interface LegacyRecordEntry {
  path: string;
  sha: string;
  status: ArtifactStatus;
  reason?: string;
  data?: Record<string, unknown>;
}

function readLegacyJsonDir(
  repoDir: string,
  sha: string,
  prefix: string,
  env?: NodeJS.ProcessEnv,
): LegacyRecordEntry[] {
  const files = listTree(repoDir, sha, env).filter(
    (p) => p.startsWith(prefix) && p.endsWith('.json'),
  );
  return files.map((file) => {
    try {
      const raw = showFileAt(repoDir, sha, file, env);
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return {
          path: file,
          sha,
          status: 'unsupported_format' as const,
          reason: 'Expected JSON object',
        };
      }
      return {
        path: file,
        sha,
        status: 'ok' as const,
        data: parsed as Record<string, unknown>,
      };
    } catch (err) {
      return {
        path: file,
        sha,
        status: 'corrupt' as const,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

export function readLegacyRemixesAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): LegacyRecordEntry[] {
  return readLegacyJsonDir(repoDir, sha, 'videoflow/remixes/', env);
}

export function readLegacyIdentitiesAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): LegacyRecordEntry[] {
  return readLegacyJsonDir(repoDir, sha, 'videoflow/identity/', env);
}

export function readLegacyStagesAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): LegacyRecordEntry[] {
  return readLegacyJsonDir(repoDir, sha, 'videoflow/stages/', env);
}
