import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const lockPath = path.join(desktopDir, 'cloudflared.lock.json');
const binDir = path.join(desktopDir, 'build', 'bin');
const licDir = path.join(desktopDir, 'build', 'licenses');

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

async function main() {
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  if (!lock.url || !lock.sha256 || !lock.asset) {
    throw new Error('cloudflared.lock.json is missing url, asset, or sha256.');
  }
  if (!/^[a-f0-9]{64}$/i.test(lock.sha256)) {
    throw new Error(
      `cloudflared.lock.json has invalid sha256 ("${lock.sha256}"). Pin a verified 64-hex SHA-256 before fetching.`,
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-cloudflared-'));
  const archivePath = path.join(tmpDir, lock.asset);
  try {
    const res = await fetch(lock.url);
    if (!res.ok) {
      throw new Error(`Failed to download ${lock.url}: HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(archivePath, buf);

    const actual = sha256File(archivePath);
    if (actual.toLowerCase() !== lock.sha256.toLowerCase()) {
      fs.unlinkSync(archivePath);
      throw new Error(
        `cloudflared SHA-256 mismatch: expected ${lock.sha256}, got ${actual}. Archive deleted.`,
      );
    }

    const extractDir = path.join(tmpDir, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xzf', archivePath, '-C', extractDir]);

    const binarySrc = path.join(extractDir, 'cloudflared');
    if (!fs.existsSync(binarySrc)) {
      throw new Error('Extracted archive does not contain cloudflared binary.');
    }

    const lipoOut = execFileSync('lipo', ['-archs', binarySrc], { encoding: 'utf8' }).trim();
    if (!lipoOut.split(/\s+/).includes('arm64')) {
      throw new Error(`cloudflared binary is not arm64 (lipo -archs: ${lipoOut}).`);
    }

    fs.mkdirSync(binDir, { recursive: true });
    const binaryDst = path.join(binDir, 'cloudflared');
    fs.copyFileSync(binarySrc, binaryDst);
    fs.chmodSync(binaryDst, 0o755);

    fs.mkdirSync(licDir, { recursive: true });
    const licenseDst = path.join(licDir, 'cloudflared-LICENSE');
    const licenseSrc = path.join(extractDir, 'LICENSE');
    if (fs.existsSync(licenseSrc)) {
      fs.copyFileSync(licenseSrc, licenseDst);
    } else {
      fs.writeFileSync(
        licenseDst,
        `cloudflared ${lock.version}\nLicense: ${lock.license || 'Apache-2.0'}\nSource: ${lock.url}\n`,
        'utf8',
      );
    }
    process.stdout.write(`Verified and staged cloudflared ${lock.version} (arm64) -> ${binaryDst}\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
