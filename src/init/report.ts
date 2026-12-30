export type OpStatus = 'planned' | 'applied' | 'skipped' | 'reverted' | 'failed';

export interface InitMove {
  code: 'MISPLACED_ARTIFACT' | 'MISPLACED_RENDER' | 'MISPLACED_ASSET';
  from: string;
  to: string;
  tracked: boolean;
  status: OpStatus;
}

export interface ManifestRewrite {
  file: string;
  pointer: string;
  oldPath: string;
  newPath: string;
  status: OpStatus;
}

export interface ManualRefCheck {
  file: string;
  line: number;
  oldPath: string;
}

export interface InitChange {
  kind: 'mkdir' | 'git_init' | 'lfs_install' | 'move' | 'gitattributes' | 'gitignore' | 'manifest' | 'multica';
  path: string;
  detail?: string;
  status: OpStatus;
}

export interface InitFinding {
  code: string;
  path?: string;
  message: string;
  paths?: string[];
  hint?: string;
}

export interface InitReport {
  dryRun: boolean;
  git: {
    version?: string;
    exists: boolean;
    branch: string;
    unborn: boolean;
    dirty: boolean;
  };
  lfs: {
    version?: string;
    installed: boolean;
    addedRules: string[];
  };
  lint: {
    schemas: 'available' | 'syntax-error' | 'skipped';
    localSchemasPresent: boolean;
    missingStandardDirs: string[];
  };
  moves: InitMove[];
  manifestRewrites: ManifestRewrite[];
  manualRefChecks: ManualRefCheck[];
  changes: InitChange[];
  warnings: InitFinding[];
  blockers: InitFinding[];
}

export function renderHumanReport(report: InitReport): string {
  const lines: string[] = [];
  lines.push(report.dryRun ? 'vf init (dry-run)' : 'vf init');
  lines.push(`  git: ${report.git.exists ? 'existing' : 'new'} branch=${report.git.branch}${report.git.dirty ? ' (dirty)' : ''}`);
  lines.push(`  lfs: ${report.lfs.installed ? 'installed' : 'not installed'} (+${report.lfs.addedRules.length} rules)`);
  if (report.moves.length > 0) {
    lines.push(`  moves (${report.moves.length}):`);
    for (const m of report.moves) {
      lines.push(`    [${m.status}] ${m.from} -> ${m.to}`);
    }
  }
  if (report.manifestRewrites.length > 0) {
    lines.push(`  manifest rewrites (${report.manifestRewrites.length}):`);
    for (const r of report.manifestRewrites) {
      lines.push(`    [${r.status}] ${r.file} ${r.pointer}: ${r.oldPath} -> ${r.newPath}`);
    }
  }
  if (report.manualRefChecks.length > 0) {
    lines.push(`  manual ref checks (${report.manualRefChecks.length}):`);
    for (const c of report.manualRefChecks) {
      lines.push(`    ${c.file}:${c.line} references ${c.oldPath}`);
    }
  }
  if (report.warnings.length > 0) {
    lines.push(`  warnings (${report.warnings.length}):`);
    for (const w of report.warnings) {
      lines.push(`    ${w.code}${w.path ? ` (${w.path})` : ''}: ${w.message}`);
    }
  }
  if (report.blockers.length > 0) {
    lines.push(`  blockers (${report.blockers.length}):`);
    for (const b of report.blockers) {
      lines.push(`    ${b.code}${b.path ? ` (${b.path})` : ''}: ${b.message}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
