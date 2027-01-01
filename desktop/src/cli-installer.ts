import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VF_LAUNCHER_MARKER = '# managed-by: VideoFlow.app vf-launcher v1';
export const DEFAULT_APP_PATH = '/Applications/VideoFlow.app';

export function buildLauncherScript(targetPath: string, appPath = DEFAULT_APP_PATH): string {
  return [
    '#!/bin/sh',
    VF_LAUNCHER_MARKER,
    `APP="${appPath}"`,
    'if [ ! -x "$APP/Contents/MacOS/VideoFlow" ]; then',
    `  echo "vf: VideoFlow.app not found at $APP. Reinstall it or remove this launcher: ${targetPath}" >&2; exit 127`,
    'fi',
    'export ELECTRON_RUN_AS_NODE=1',
    'export PATH="$APP/Contents/Resources/bin:$PATH"',
    'exec "$APP/Contents/MacOS/VideoFlow" "$APP/Contents/Resources/core/dist/cli.js" "$@"',
    '',
  ].join('\n');
}

export type CliStatus = 'absent' | 'ok' | 'stale' | 'foreign' | 'symlink' | 'other-user';

export interface InspectResult {
  status: CliStatus;
  targetPath: string;
  detail?: string;
}

export function isAppInApplications(exePath: string, appPath = DEFAULT_APP_PATH): boolean {
  const normalized = path.resolve(exePath);
  const expectedPrefix = path.resolve(appPath) + path.sep;
  return normalized.startsWith(expectedPrefix);
}

export function isSafeWritableDir(dirPath: string, currentUid = process.getuid?.() ?? -1): boolean {
  let cur = path.resolve(dirPath);
  while (true) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return false;
      if (st.uid !== 0 && st.uid !== currentUid) return false;
      if ((st.mode & 0o022) !== 0) return false;
    } catch {
      return false;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function chooseInstallTarget(
  homeDir = os.homedir(),
  currentUid = process.getuid?.() ?? -1,
): { targetPath: string; needsPathHint: boolean } {
  const systemBin = '/usr/local/bin';
  if (isSafeWritableDir(systemBin, currentUid)) {
    return { targetPath: path.join(systemBin, 'vf'), needsPathHint: false };
  }
  return { targetPath: path.join(homeDir, '.local', 'bin', 'vf'), needsPathHint: true };
}

export function inspectLauncher(
  targetPath: string,
  appPath = DEFAULT_APP_PATH,
  currentUid = process.getuid?.() ?? -1,
): InspectResult {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { status: 'absent', targetPath };
    }
    return { status: 'foreign', targetPath, detail: String(err) };
  }

  if (st.isSymbolicLink()) {
    return { status: 'symlink', targetPath, detail: 'Target is a symlink; refusing to modify.' };
  }
  if (!st.isFile()) {
    return { status: 'foreign', targetPath, detail: 'Target is not a regular file.' };
  }
  if (currentUid >= 0 && st.uid !== currentUid) {
    return { status: 'other-user', targetPath, detail: 'Target is owned by another user.' };
  }

  const content = fs.readFileSync(targetPath, 'utf8');
  if (!content.includes(VF_LAUNCHER_MARKER)) {
    return { status: 'foreign', targetPath, detail: 'Target is not managed by VideoFlow.app.' };
  }

  const expected = buildLauncherScript(targetPath, appPath);
  if (content === expected && (st.mode & 0o777) === 0o755) {
    return { status: 'ok', targetPath };
  }
  return { status: 'stale', targetPath };
}

export function installLauncher(
  targetPath: string,
  appPath = DEFAULT_APP_PATH,
  currentUid = process.getuid?.() ?? -1,
): { action: 'installed' | 'updated'; message: string } {
  const existing = inspectLauncher(targetPath, appPath, currentUid);
  if (existing.status === 'foreign' || existing.status === 'symlink' || existing.status === 'other-user') {
    throw new Error(`Refusing to overwrite ${targetPath}: ${existing.detail ?? existing.status}`);
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const script = buildLauncherScript(targetPath, appPath);
  const tmpPath = path.join(path.dirname(targetPath), `.vf-tmp-${process.pid}-${Date.now()}`);

  const fd = fs.openSync(tmpPath, 'wx', 0o755);
  try {
    fs.writeFileSync(fd, script, 'utf8');
  } finally {
    fs.closeSync(fd);
  }

  try {
    if (existing.status === 'absent') {
      // Atomic link fails with EEXIST if another process created targetPath between check and link.
      fs.linkSync(tmpPath, targetPath);
      fs.unlinkSync(tmpPath);
      return {
        action: 'installed',
        message: `Launcher script written to ${targetPath}. Run "command -v vf" in a new terminal to verify.`,
      };
    }

    // Re-check right before rename for managed stale/ok updates.
    const recheck = inspectLauncher(targetPath, appPath, currentUid);
    if (recheck.status !== 'stale' && recheck.status !== 'ok') {
      throw new Error(`Target changed before update: ${recheck.status}`);
    }
    fs.renameSync(tmpPath, targetPath);
    return {
      action: 'updated',
      message: `Launcher script updated at ${targetPath}. Run "command -v vf" in a new terminal to verify.`,
    };
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

export function uninstallLauncher(
  targetPath: string,
  appPath = DEFAULT_APP_PATH,
  currentUid = process.getuid?.() ?? -1,
): { removed: boolean } {
  const existing = inspectLauncher(targetPath, appPath, currentUid);
  if (existing.status === 'absent') return { removed: false };
  if (existing.status !== 'ok' && existing.status !== 'stale') {
    throw new Error(`Refusing to uninstall ${targetPath}: ${existing.detail ?? existing.status}`);
  }
  fs.unlinkSync(targetPath);
  return { removed: true };
}
