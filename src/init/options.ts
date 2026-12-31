import { EXIT_CODE, VideoFlowError } from '../errors.js';
import { DEFAULT_LFS_THRESHOLD, normalizeLfsExt, parseLfsThreshold } from '../git/lfs-policy.js';
import { assertRepoValue } from '../repo-target.js';

export type InitLayout = 'openmontage' | 'minimal';

export interface InitOptions {
  repo: string;
  dryRun: boolean;
  layout: InitLayout;
  branch?: string;
  lfsThreshold: number;
  lfsExtensions: string[];
  multica: boolean;
  json: boolean;
}

export function parseInitArgs(args: string[]): InitOptions {
  let repo: string | undefined;
  let dryRun = false;
  let layout: InitLayout = 'openmontage';
  let branch: string | undefined;
  let lfsThreshold = DEFAULT_LFS_THRESHOLD;
  const lfsExtSet = new Set<string>();
  let multica = false;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--multica') {
      multica = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--repo' && i + 1 < args.length) {
      const raw = args[++i]!;
      assertRepoValue(raw, 'init');
      repo = raw;
    } else if (arg === '--layout' && i + 1 < args.length) {
      const val = args[++i]!;
      if (val !== 'openmontage' && val !== 'minimal') {
        throw new VideoFlowError(`Invalid --layout value: ${val}. Expected openmontage or minimal.`, EXIT_CODE.VALIDATION, 'INVALID_LAYOUT');
      }
      layout = val;
    } else if (arg === '--branch' && i + 1 < args.length) {
      branch = args[++i]!;
      if (!branch) {
        throw new VideoFlowError('Invalid --branch value: empty string.', EXIT_CODE.VALIDATION, 'INVALID_BRANCH');
      }
    } else if (arg === '--lfs-threshold' && i + 1 < args.length) {
      lfsThreshold = parseLfsThreshold(args[++i]!);
    } else if (arg === '--lfs-ext' && i + 1 < args.length) {
      lfsExtSet.add(normalizeLfsExt(args[++i]!));
    } else {
      throw new VideoFlowError(`Unknown flag for init: ${arg}`, EXIT_CODE.VALIDATION, 'UNKNOWN_FLAG');
    }
  }

  if (repo === '') {
    throw new VideoFlowError('Missing required --repo <dir>.', EXIT_CODE.VALIDATION, 'MISSING_REPO');
  }
  if (repo === undefined) {
    if (dryRun) {
      repo = '.';
    } else {
      throw new VideoFlowError(
        'Missing required --repo <dir>. Pass "vf init --repo ." to initialize the current directory, or use --dry-run to inspect it.',
        EXIT_CODE.VALIDATION,
        'MISSING_REPO',
      );
    }
  }

  return {
    repo,
    dryRun,
    layout,
    ...(branch !== undefined ? { branch } : {}),
    lfsThreshold,
    lfsExtensions: [...lfsExtSet],
    multica,
    json,
  };
}
