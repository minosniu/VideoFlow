import path from 'node:path';

export const STANDARD_DIRS = ['assets', 'artifacts', 'renders'] as const;

export const INIT_LOCK_FILE = '.videoflow-init.lock';

export const IGNORE_RULES = [
  '/renders/proxy-*.mp4',
  '.cache/',
  'tmp/',
  '*.tmp',
  '.DS_Store',
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  'credentials.json',
  '.ssh/',
] as const;

export const MULTICA_ENV_PATH = '.multica/environments.toml';
export const MULTICA_ENV_TEMPLATE = `[environments.videoflow]
start = "vf serve --repo . --port $MULTICA_PORT"
`;

export const OPENMONTAGE_DIR_ENV = 'OPENMONTAGE_DIR';
export const MULTICA_DIR_NAME = '.multica';

const ARTIFACT_BASENAMES = new Set([
  'script.md',
  'storyboard.json',
  'asset_manifest.json',
  'edit_decisions.json',
]);

const ARTIFACT_EXTENSIONS = new Set(['.srt', '.vtt', '.ass']);

export function isProxyPath(rel: string): boolean {
  const base = path.posix.basename(rel);
  return /^proxy-.*\.mp4$/i.test(base) || rel.startsWith('renders/proxy-');
}

export function isExcludedFromMove(rel: string): boolean {
  if (isProxyPath(rel)) return true;
  if (rel.startsWith(`${MULTICA_DIR_NAME}/`) || rel === MULTICA_DIR_NAME) return true;
  if (rel.startsWith('schemas/') || rel === 'schemas') return true;
  const base = path.posix.basename(rel);
  if (rel === base) {
    if (/^README/i.test(base)) return true;
    if (/^checkpoint_.*\.json$/i.test(base)) return true;
    if (base === '.gitignore' || base === '.gitattributes' || base === INIT_LOCK_FILE) return true;
  }
  return false;
}

export function classifyLayoutMove(
  rel: string,
  isLfsCandidate: boolean,
): { code: 'MISPLACED_ARTIFACT' | 'MISPLACED_RENDER' | 'MISPLACED_ASSET'; to: string } | null {
  if (isExcludedFromMove(rel)) return null;
  const base = path.posix.basename(rel);
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : '';

  if (!rel.startsWith('artifacts/')) {
    if (ARTIFACT_BASENAMES.has(base) || ARTIFACT_EXTENSIONS.has(ext)) {
      return { code: 'MISPLACED_ARTIFACT', to: `artifacts/${base}` };
    }
  }

  if (rel === base && (base === 'output.mp4' || /^final.*\.mp4$/i.test(base))) {
    return { code: 'MISPLACED_RENDER', to: `renders/${base}` };
  }

  if (isLfsCandidate) {
    const inRoot = !rel.includes('/');
    const inRaw = rel.startsWith('raw/') || rel.startsWith('media/') || rel.startsWith('clips/');
    if (inRoot || inRaw) {
      return { code: 'MISPLACED_ASSET', to: `assets/${rel}` };
    }
  }

  return null;
}

export function getOpenMontageSchemasDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = env[OPENMONTAGE_DIR_ENV];
  if (!dir) return null;
  return path.join(dir, 'schemas', 'artifacts');
}
