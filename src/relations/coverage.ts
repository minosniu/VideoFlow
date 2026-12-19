import { BlockedError } from '../errors.js';
import { isLfsPath, isTextMediaPath, listTree } from '../git/index.js';
import { loadGraph, producerForPath } from './graph.js';
import { listAssets, tracePath } from './query.js';

export interface CoverageReport {
  snapshotSha: string;
  denominator: string[];
  covered: string[];
  missing: string[];
  ratio: number;
  stages: Record<string, number>;
}

function isPersistent(rel: string): boolean {
  if (rel.startsWith('videoflow/') || rel.startsWith('checkpoint_') || rel.endsWith('.json')) {
    return false;
  }
  return isLfsPath(rel) || isTextMediaPath(rel) || rel.startsWith('exports/') || rel.startsWith('renders/');
}

export function measureCoverage(
  repoDir: string,
  snapshotSha: string,
  env?: NodeJS.ProcessEnv,
): CoverageReport {
  const denominator = listTree(repoDir, snapshotSha, env).filter(isPersistent).sort();
  const graph = loadGraph(repoDir, snapshotSha, env);
  const covered: string[] = [];
  const missing: string[] = [];
  const stages: Record<string, number> = {};
  for (const rel of denominator) {
    const producer = producerForPath(graph, rel);
    const traced = (() => {
      try {
        return tracePath({ repoDir, at: snapshotSha, path: rel, env });
      } catch {
        return null;
      }
    })();
    if (producer !== undefined && producer.event.evidence.length > 0 && traced !== null) {
      covered.push(rel);
      stages[producer.stage] = (stages[producer.stage] ?? 0) + 1;
    } else {
      missing.push(rel);
    }
  }
  const produced = listAssets({ repoDir, at: snapshotSha, relation: 'produced', env });
  const derived = listAssets({ repoDir, at: snapshotSha, relation: 'derived', env });
  const reverse = new Set(
    [...produced.items, ...derived.items]
      .map((item) => item.path)
      .filter((item): item is string => item !== undefined),
  );
  for (const rel of covered) {
    if (!reverse.has(rel) && producerForPath(graph, rel)?.event.action !== 'import') {
      missing.push(rel);
    }
  }
  const uniqueMissing = [...new Set(missing)].sort();
  const uniqueCovered = covered.filter((rel) => !uniqueMissing.includes(rel));
  return {
    snapshotSha,
    denominator,
    covered: uniqueCovered,
    missing: uniqueMissing,
    ratio: denominator.length === 0 ? 1 : uniqueCovered.length / denominator.length,
    stages,
  };
}

export function assertFullCoverage(
  repoDir: string,
  snapshotSha: string,
  env?: NodeJS.ProcessEnv,
): CoverageReport {
  const report = measureCoverage(repoDir, snapshotSha, env);
  if (report.ratio < 1 || report.missing.length > 0) {
    throw new BlockedError(
      'COVERAGE_INCOMPLETE',
      report.missing,
      `BLOCKED COVERAGE_INCOMPLETE: ${report.missing.join(', ') || 'coverage below 100%'}`,
    );
  }
  return report;
}
