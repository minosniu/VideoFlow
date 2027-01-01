import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const rootDir = path.resolve(desktopDir, '..');

function parseMinNode(range) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(range);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function semverGte(actual, min) {
  for (let i = 0; i < 3; i++) {
    if (actual[i] > min[i]) return true;
    if (actual[i] < min[i]) return false;
  }
  return true;
}

function main() {
  const appPath = process.argv[2] ?? path.join(desktopDir, 'release', 'mac-arm64', 'VideoFlow.app');
  if (!fs.existsSync(appPath)) {
    throw new Error(`App bundle not found: ${appPath}`);
  }
  const exePath = path.join(appPath, 'Contents', 'MacOS', 'VideoFlow');
  const resourcesPath = path.join(appPath, 'Contents', 'Resources');
  const coreCli = path.join(resourcesPath, 'core', 'dist', 'cli.js');
  const cloudflared = path.join(resourcesPath, 'bin', 'cloudflared');

  if (!fs.existsSync(coreCli)) {
    throw new Error(`Missing staged CLI: ${coreCli}`);
  }
  if (!fs.existsSync(cloudflared)) {
    throw new Error(`Missing bundled cloudflared: ${cloudflared}`);
  }

  const st = fs.statSync(cloudflared);
  if ((st.mode & 0o111) === 0) {
    throw new Error(`Bundled cloudflared is not executable: ${cloudflared}`);
  }

  const arch = execFileSync('lipo', ['-archs', cloudflared], { encoding: 'utf8' }).trim();
  if (!arch.split(/\s+/).includes('arm64')) {
    throw new Error(`Bundled cloudflared is not arm64: ${arch}`);
  }

  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };

  const cliVersion = execFileSync(exePath, [coreCli, '--version'], { env, encoding: 'utf8' }).trim();
  if (cliVersion !== rootPkg.version) {
    throw new Error(`CLI version mismatch: expected ${rootPkg.version}, got ${cliVersion}`);
  }

  const skillPath = execFileSync(exePath, [coreCli, 'skill', 'path'], { env, encoding: 'utf8' }).trim();
  const expectedSkillDir = path.join(resourcesPath, 'core', 'skills', 'videoflow');
  if (!skillPath.startsWith(expectedSkillDir)) {
    throw new Error(`skill path mismatch: expected under ${expectedSkillDir}, got ${skillPath}`);
  }

  const nodeVerRaw = execFileSync(exePath, ['-e', 'process.stdout.write(process.versions.node)'], {
    env,
    encoding: 'utf8',
  }).trim();
  const actualNode = parseMinNode(nodeVerRaw);
  const minNode = parseMinNode(rootPkg.engines?.node ?? '>=22.13.0');
  if (!actualNode || !minNode || !semverGte(actualNode, minNode)) {
    throw new Error(
      `Bundled Node ${nodeVerRaw} does not satisfy root engines.node (${rootPkg.engines?.node})`,
    );
  }

  // Verify Electron fuse RunAsNode is enabled in the built framework binary (required by vf CLI launcher).
  const fuseSentinel = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
  const frameworkPath = path.join(
    appPath,
    'Contents',
    'Frameworks',
    'Electron Framework.framework',
    'Electron Framework',
  );
  const fuseTargetPath = fs.existsSync(frameworkPath) ? frameworkPath : exePath;
  const binBuf = fs.readFileSync(fuseTargetPath);
  const sentinelIdx = binBuf.indexOf(fuseSentinel);
  if (sentinelIdx === -1) {
    throw new Error(`Could not locate Electron fuse wire sentinel in ${fuseTargetPath}.`);
  }
  const fuseVersion = binBuf[sentinelIdx + fuseSentinel.length];
  const fuseCount = binBuf[sentinelIdx + fuseSentinel.length + 1];
  const runAsNodeByte = binBuf[sentinelIdx + fuseSentinel.length + 2];
  if (fuseVersion !== 1 || fuseCount < 1 || runAsNodeByte !== 0x31) {
    throw new Error(
      `Expected Electron fuse RunAsNode=enabled (0x31), got version=${fuseVersion} count=${fuseCount} byte=0x${runAsNodeByte?.toString(16)}`,
    );
  }

  process.stdout.write(
    `verify-app OK: version=${cliVersion}, node=${nodeVerRaw}, runAsNode=enabled, cloudflared=${arch}, skill=${skillPath}\n`,
  );
}

main();
