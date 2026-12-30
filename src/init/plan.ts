import fs from 'node:fs';
import path from 'node:path';
import { EXIT_CODE, VideoFlowError } from '../errors.js';
import { runGit } from '../git/exec.js';
import {
  classifyCandidate,
  compareRepoPaths,
  isPolicyExcluded,
  isPolicySecret,
  makeLfsPolicy,
  repoExtension,
  SAMPLE_BYTES,
} from '../git/lfs-policy.js';
import {
  checkGitEnvOverrides,
  inspectRepoState,
  inspectTools,
  isGitAtLeast228,
  resolveTargetPath,
  scanRegularFiles,
} from './inspect.js';
import {
  classifyLayoutMove,
  getOpenMontageSchemasDir,
  INIT_LOCK_FILE,
  isProxyPath,
  MULTICA_ENV_PATH,
  MULTICA_ENV_TEMPLATE,
  STANDARD_DIRS,
} from './layout.js';
import { planManifestRewrites, scanManualTextRefs } from './manifest-refs.js';
import type { InitOptions } from './options.js';
import type { InitChange, InitFinding, InitMove, InitReport, ManifestRewrite, ManualRefCheck } from './report.js';
import { buildGitattributesRuleLines, getDesiredIgnoreLines, mergeRuleFile } from './rules.js';

export interface InitPlan {
  canonicalTarget: string;
  targetExists: boolean;
  report: InitReport;
  nextGitattributes: string | null;
  nextGitignore: string | null;
  manifestContents: Map<string, string>;
  writeMultica: boolean;
}

function readFileSample(absPath: string, maxBytes = SAMPLE_BYTES): { sample: Uint8Array; atEof: boolean } {
  const fd = fs.openSync(absPath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    const stat = fs.fstatSync(fd);
    return { sample: buf.subarray(0, n), atEof: n >= stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

export function isLfsInstalledLocal(repoDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const res = runGit(['config', '--local', '--get', 'filter.lfs.clean'], { cwd: repoDir, env, allowFail: true });
  return res.status === 0 && res.stdout.trim().length > 0;
}

export function hasIncompatibleHooks(repoDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const bad: string[] = [];
  for (const name of ['pre-push', 'post-checkout', 'post-commit', 'post-merge']) {
    const pRes = runGit(['rev-parse', '--git-path', `hooks/${name}`], { cwd: repoDir, env, allowFail: true });
    if (pRes.status !== 0) continue;
    const hookPath = path.resolve(repoDir, pRes.stdout.trim());
    if (!fs.existsSync(hookPath)) continue;
    const text = fs.readFileSync(hookPath, 'utf8');
    if (!text.includes('git lfs')) {
      bad.push(name);
    }
  }
  return bad;
}

export function buildInitPlan(opts: InitOptions, env: NodeJS.ProcessEnv = process.env): InitPlan {
  const warnings: InitFinding[] = [];
  const blockers: InitFinding[] = [];
  const changes: InitChange[] = [];
  const moves: InitMove[] = [];
  const manifestRewrites: ManifestRewrite[] = [];
  const manualRefChecks: ManualRefCheck[] = [];
  const manifestContents = new Map<string, string>();

  blockers.push(...checkGitEnvOverrides(env));
  const tools = inspectTools(env);
  blockers.push(...tools.blockers);

  const target = resolveTargetPath(opts.repo);
  blockers.push(...target.blockers);

  const repoState = inspectRepoState(target.canonical, target.exists, env);
  blockers.push(...repoState.blockers);

  const branch = repoState.isRepo ? repoState.branch : (opts.branch ?? 'main');
  if (repoState.isRepo && opts.branch !== undefined) {
    throw new VideoFlowError('--branch cannot be used with an existing repository.', EXIT_CODE.VALIDATION, 'INVALID_BRANCH');
  }
  if (!repoState.isRepo && tools.gitVersion && !isGitAtLeast228(tools.gitVersion)) {
    blockers.push({ code: 'MISSING_TOOL', message: `Git >= 2.28 required for new repos, found ${tools.gitVersion}.` });
  }
  if (!repoState.isRepo && opts.branch) {
    const refCheck = runGit(['check-ref-format', '--branch', opts.branch], { cwd: process.cwd(), env, allowFail: true });
    if (refCheck.status !== 0) {
      blockers.push({ code: 'INVALID_BRANCH', message: `Invalid branch name: ${opts.branch}` });
    }
  }

  const lfsInstalled = repoState.isRepo ? isLfsInstalledLocal(target.canonical, env) : false;

  // Schemas lint
  const localSchemasPresent = target.exists && fs.existsSync(path.join(target.canonical, 'schemas'));
  if (localSchemasPresent) {
    warnings.push({
      code: 'FORBIDDEN_LOCAL_SCHEMAS',
      path: 'schemas',
      message: 'Local schemas/ directory exists; VideoFlow will not modify or use it.',
    });
  }
  const omSchemasDir = getOpenMontageSchemasDir(env);
  const schemasStatus: InitReport['lint']['schemas'] =
    omSchemasDir && fs.existsSync(omSchemasDir) ? 'available' : 'skipped';

  const missingStandardDirs: string[] = [];
  if (opts.layout === 'openmontage') {
    for (const d of STANDARD_DIRS) {
      if (!target.exists || !fs.existsSync(path.join(target.canonical, d))) {
        missingStandardDirs.push(d);
        warnings.push({
          code: 'MISSING_STANDARD_DIR',
          path: d,
          message: `Standard directory ${d}/ does not exist.`,
        });
        changes.push({ kind: 'mkdir', path: d, status: 'planned' });
      }
    }
  }

  if (!repoState.isRepo) {
    changes.push({ kind: 'git_init', path: '.', detail: `git init -b ${branch}`, status: 'planned' });
  }
  if (!lfsInstalled) {
    if (repoState.isRepo) {
      const badHooks = hasIncompatibleHooks(target.canonical, env);
      for (const h of badHooks) {
        blockers.push({
          code: 'INCOMPATIBLE_HOOK',
          path: `.git/hooks/${h}`,
          message: `Existing hook ${h} does not invoke git lfs.`,
        });
      }
    }
    changes.push({ kind: 'lfs_install', path: '.', detail: 'git lfs install --local', status: 'planned' });
  }

  // Scan files (never open secret content!)
  const policy = makeLfsPolicy({ threshold: opts.lfsThreshold, extensions: opts.lfsExtensions });
  const allFiles = target.exists ? scanRegularFiles(target.canonical).filter((f) => f !== INIT_LOCK_FILE) : [];

  const exactLfsPaths = new Set<string>();
  const moveMap = new Map<string, string>();
  const finalCandidates: string[] = [];

  for (const rel of allFiles) {
    const isSecret = isPolicySecret(rel);
    const isProxy = isProxyPath(rel);
    const tracked = repoState.trackedFiles.has(rel);

    if (isSecret || isProxy) {
      let ignored = false;
      if (repoState.isRepo && !tracked) {
        const ig = runGit(['check-ignore', '-q', '--', rel], { cwd: target.canonical, env, allowFail: true });
        ignored = ig.status === 0;
      }
      if (tracked || !ignored) {
        warnings.push({
          code: 'UNIGNORED_PROXY_OR_SECRET',
          path: rel,
          message: tracked
            ? 'Tracked proxy or secret file; untrack manually.'
            : 'Proxy or secret file lacks an ignore rule.',
          ...(tracked ? { hint: `Run: git rm --cached -- "${rel}"` } : {}),
        });
      }
      continue;
    }

    if (isPolicyExcluded(rel)) continue;

    // Skip ignored untracked files
    if (repoState.isRepo && !tracked) {
      const ig = runGit(['check-ignore', '-q', '--', rel], { cwd: target.canonical, env, allowFail: true });
      if (ig.status === 0) continue;
    }

    const abs = path.join(target.canonical, rel);
    const stat = fs.lstatSync(abs);
    const { sample, atEof } = readFileSample(abs);
    const reason = classifyCandidate(rel, stat.size, sample, atEof, policy);

    let dest = rel;
    if (opts.layout === 'openmontage') {
      const mv = classifyLayoutMove(rel, reason !== null);
      if (mv) {
        dest = mv.to;
        moveMap.set(rel, dest);
        moves.push({ code: mv.code, from: rel, to: dest, tracked, status: 'planned' });
        changes.push({ kind: 'move', path: `${rel} -> ${dest}`, status: 'planned' });
      }
    }

    if (reason !== null) {
      finalCandidates.push(dest);
      if (reason !== 'extension' || !policy.extensions.has(repoExtension(dest))) {
        exactLfsPaths.add(dest);
      }
    }
  }

  // Move collision checks
  const seenDest = new Map<string, string>();
  for (const m of moves) {
    const key = m.to.normalize('NFC').toLowerCase();
    if (seenDest.has(key)) {
      blockers.push({
        code: 'MOVE_COLLISION',
        path: m.to,
        message: `Multiple files map to destination ${m.to} (${seenDest.get(key)} and ${m.from}).`,
      });
    } else {
      seenDest.set(key, m.from);
    }
    const destAbs = path.join(target.canonical, m.to);
    if (target.exists && fs.existsSync(destAbs) && !moveMap.has(m.to)) {
      blockers.push({
        code: 'MOVE_COLLISION',
        path: m.to,
        message: `Destination already exists: ${m.to}.`,
      });
    }
  }

  // Rules: .gitattributes and .gitignore
  const gitattrAbs = path.join(target.canonical, '.gitattributes');
  const existingGitattr = target.exists && fs.existsSync(gitattrAbs) ? fs.readFileSync(gitattrAbs, 'utf8') : null;
  const desiredAttrLines = buildGitattributesRuleLines(policy.extensions, exactLfsPaths);
  const mergedAttr = mergeRuleFile(existingGitattr, desiredAttrLines);
  const nextGitattributes = mergedAttr.addedLines.length > 0 ? mergedAttr.newText : null;
  if (nextGitattributes !== null) {
    changes.push({ kind: 'gitattributes', path: '.gitattributes', detail: `+${mergedAttr.addedLines.length} rules`, status: 'planned' });
  }

  const gitignoreAbs = path.join(target.canonical, '.gitignore');
  const existingGitignore = target.exists && fs.existsSync(gitignoreAbs) ? fs.readFileSync(gitignoreAbs, 'utf8') : null;
  const desiredIgnoreLines = getDesiredIgnoreLines();
  const mergedIgnore = mergeRuleFile(existingGitignore, desiredIgnoreLines);
  const nextGitignore = mergedIgnore.addedLines.length > 0 ? mergedIgnore.newText : null;
  if (nextGitignore !== null) {
    changes.push({ kind: 'gitignore', path: '.gitignore', detail: `+${mergedIgnore.addedLines.length} rules`, status: 'planned' });
  }

  // Manifest rewrites & manual ref checks
  if (opts.layout === 'openmontage' && moves.length > 0) {
    const assetIds = new Set<string>();
    const manifestSource = allFiles.find((f) => path.posix.basename(f) === 'asset_manifest.json');
    if (manifestSource) {
      const raw = fs.readFileSync(path.join(target.canonical, manifestSource), 'utf8');
      try {
        const parsed = JSON.parse(raw) as { assets?: Array<{ id?: unknown }> };
        if (Array.isArray(parsed.assets)) {
          for (const a of parsed.assets) {
            if (typeof a?.id === 'string') assetIds.add(a.id);
          }
        }
      } catch {
        // handled below
      }
    }

    for (const rel of allFiles) {
      const base = path.posix.basename(rel);
      if (base === 'asset_manifest.json' || base === 'edit_decisions.json') {
        const finalFile = moveMap.get(rel) ?? rel;
        const raw = fs.readFileSync(path.join(target.canonical, rel), 'utf8');
        const res = planManifestRewrites(finalFile, raw, moveMap, assetIds);
        if (res.parseError) {
          warnings.push({
            code: 'MANIFEST_PARSE_ERROR',
            path: finalFile,
            message: `Could not parse JSON: ${res.parseError}`,
          });
        } else {
          manifestRewrites.push(...res.rewrites);
          manualRefChecks.push(...res.manualRefChecks);
          if (res.rewrites.length > 0) {
            manifestContents.set(finalFile, res.newContent);
            changes.push({ kind: 'manifest', path: finalFile, detail: `${res.rewrites.length} rewrites`, status: 'planned' });
          }
        }
      } else if (!isPolicyExcluded(rel) && (base.endsWith('.md') || base.endsWith('.txt') || base.endsWith('.json'))) {
        const abs = path.join(target.canonical, rel);
        const stat = fs.lstatSync(abs);
        if (stat.size <= 1024 * 1024) {
          const text = fs.readFileSync(abs, 'utf8');
          manualRefChecks.push(...scanManualTextRefs(rel, text, [...moveMap.keys()]));
        }
      }
    }
  }

  // Multica template
  const multicaAbs = path.join(target.canonical, MULTICA_ENV_PATH);
  const writeMultica = opts.multica && (!target.exists || !fs.existsSync(multicaAbs));
  if (writeMultica) {
    changes.push({ kind: 'multica', path: MULTICA_ENV_PATH, status: 'planned' });
  }

  // Dirty repo blocks mutating runs (when plan is non-empty)
  if (repoState.isRepo && repoState.dirty && changes.length > 0) {
    blockers.push({
      code: 'DIRTY_REPO',
      message: `Repository has uncommitted changes: ${repoState.dirtyReasons.slice(0, 5).join(', ')}`,
      paths: repoState.dirtyReasons,
    });
  }

  // Sort lists consistently
  moves.sort((a, b) => compareRepoPaths(a.from, b.from));
  manifestRewrites.sort((a, b) => compareRepoPaths(a.file, b.file) || compareRepoPaths(a.pointer, b.pointer));
  manualRefChecks.sort((a, b) => compareRepoPaths(a.file, b.file) || a.line - b.line);

  return {
    canonicalTarget: target.canonical,
    targetExists: target.exists,
    nextGitattributes,
    nextGitignore,
    manifestContents,
    writeMultica,
    report: {
      dryRun: opts.dryRun,
      git: {
        ...(tools.gitVersion ? { version: tools.gitVersion } : {}),
        exists: repoState.isRepo,
        branch,
        unborn: repoState.unborn,
        dirty: repoState.dirty,
      },
      lfs: {
        ...(tools.lfsVersion ? { version: tools.lfsVersion } : {}),
        installed: lfsInstalled,
        addedRules: mergedAttr.addedLines,
      },
      lint: {
        schemas: schemasStatus,
        localSchemasPresent,
        missingStandardDirs,
      },
      moves,
      manifestRewrites,
      manualRefChecks,
      changes,
      warnings,
      blockers,
    },
  };
}

export function getMulticaTemplate(): string {
  return MULTICA_ENV_TEMPLATE;
}
