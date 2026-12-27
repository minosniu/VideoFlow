import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const ROOT = process.cwd();
const INSTALL_SH = path.join(ROOT, 'scripts', 'install.sh');
const INSTALL_PS1 = path.join(ROOT, 'scripts', 'install.ps1');

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function detectNodePlatform(): { osName: string; archName: string } {
  const osName = process.platform === 'darwin' ? 'darwin' : 'linux';
  const archName = process.arch === 'arm64' ? 'arm64' : 'x64';
  return { osName, archName };
}

function runAsync(
  cmd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('installer scripts (install.sh & install.ps1)', () => {
  let tmpRoot = '';
  let pkgVersion = '';
  let tgzPath = '';
  let tgzName = '';
  let tgzSha = '';
  let nodeTarballPath = '';
  let nodeTarballName = '';
  let nodeTarballSha = '';
  let server: http.Server | undefined;
  let baseUrl = '';
  let corruptSums = false;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-installer-test-'));
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    pkgVersion = pkg.version;

    // Pack a real tarball using npm pack (skip prepack rebuild since dist/ is already built)
    const packDir = path.join(tmpRoot, 'pack');
    fs.mkdirSync(packDir, { recursive: true });
    execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        npm_config_cache: path.join(tmpRoot, 'npm-cache'),
      },
    });
    tgzName = `videoflow-${pkgVersion}.tgz`;
    tgzPath = path.join(packDir, tgzName);
    assert.ok(fs.existsSync(tgzPath), `Expected packed tarball at ${tgzPath}`);
    tgzSha = sha256File(tgzPath);

    // Create a lightweight fake portable Node.js tarball that delegates to current process.execPath
    const { osName, archName } = detectNodePlatform();
    const fakeNodeVer = '22.14.0';
    const fakeNodeDirName = `node-v${fakeNodeVer}-${osName}-${archName}`;
    const fakeNodeRoot = path.join(tmpRoot, 'fake-node-src', fakeNodeDirName);
    fs.mkdirSync(path.join(fakeNodeRoot, 'bin'), { recursive: true });
    const shimPath = path.join(fakeNodeRoot, 'bin', 'node');
    fs.writeFileSync(
      shimPath,
      `#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
      { mode: 0o755 },
    );
    nodeTarballName = `${fakeNodeDirName}.tar.gz`;
    nodeTarballPath = path.join(tmpRoot, nodeTarballName);
    execFileSync('tar', ['-czf', nodeTarballPath, '-C', path.join(tmpRoot, 'fake-node-src'), fakeNodeDirName]);
    nodeTarballSha = sha256File(nodeTarballPath);

    // Start local HTTP server mimicking GitHub Releases + nodejs.org/dist
    server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      if (url === '/minosniu/VideoFlow/releases/latest') {
        res.statusCode = 302;
        res.setHeader('Location', `${baseUrl}/minosniu/VideoFlow/releases/tag/v${pkgVersion}`);
        res.end();
        return;
      }
      if (url === `/minosniu/VideoFlow/releases/tag/v${pkgVersion}`) {
        res.statusCode = 200;
        res.end('ok');
        return;
      }
      if (url === `/minosniu/VideoFlow/releases/download/v${pkgVersion}/${tgzName}`) {
        res.statusCode = 200;
        fs.createReadStream(tgzPath).pipe(res);
        return;
      }
      if (url === `/minosniu/VideoFlow/releases/download/v${pkgVersion}/SHA256SUMS`) {
        res.statusCode = 200;
        const hash = corruptSums ? '0'.repeat(64) : tgzSha;
        res.end(`${hash}  ${tgzName}\n`);
        return;
      }
      if (url === `/node-dist/v${fakeNodeVer}/SHASUMS256.txt`) {
        res.statusCode = 200;
        res.end(`${nodeTarballSha}  ${nodeTarballName}\n`);
        return;
      }
      if (url === `/node-dist/v${fakeNodeVer}/${nodeTarballName}`) {
        res.statusCode = 200;
        fs.createReadStream(nodeTarballPath).pipe(res);
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });

    await new Promise<void>((resolve) => {
      server!.listen(0, '127.0.0.1', () => {
        const addr = server!.address();
        assert.ok(addr && typeof addr !== 'string');
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    if (tmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('install.sh passes POSIX sh -n syntax check and supports --help', () => {
    const syntax = spawnSync('sh', ['-n', INSTALL_SH], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);

    const help = spawnSync('sh', [INSTALL_SH, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.ok(help.stdout.includes('--version'));
    assert.ok(help.stdout.includes('--uninstall'));
  });

  it('install.sh installs latest release via redirect, verifies SHA256, runs vf, and uninstalls cleanly', async () => {
    corruptSums = false;
    const installDir = path.join(tmpRoot, 'inst-sys');
    const binDir = path.join(tmpRoot, 'bin-sys');

    const res = await runAsync(
      'sh',
      [INSTALL_SH, '--install-dir', installDir, '--bin-dir', binDir, '--no-modify-path'],
      {
        ...process.env,
        VF_GITHUB_BASE: baseUrl,
        VF_NODE_DIST_BASE: `${baseUrl}/node-dist`,
      },
    );
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);

    const vfBin = path.join(binDir, 'vf');
    assert.ok(fs.existsSync(vfBin), 'vf wrapper should exist');

    const verOut = execFileSync(vfBin, ['--version'], { encoding: 'utf8' }).trim();
    assert.equal(verOut, pkgVersion);

    const skillPath = execFileSync(vfBin, ['skill', 'path'], { encoding: 'utf8' }).trim();
    assert.ok(fs.existsSync(path.join(skillPath, 'SKILL.md')), `SKILL.md should exist at ${skillPath}`);

    // Uninstall
    const uninst = await runAsync(
      'sh',
      [INSTALL_SH, '--install-dir', installDir, '--bin-dir', binDir, '--uninstall'],
    );
    assert.equal(uninst.status, 0, uninst.stderr);
    assert.equal(fs.existsSync(vfBin), false, 'vf wrapper should be removed');
    assert.equal(fs.existsSync(installDir), false, 'install dir should be removed');
  });

  it('install.sh provisions portable Node.js runtime when forced or system Node is absent', async () => {
    corruptSums = false;
    const installDir = path.join(tmpRoot, 'inst-portable');
    const binDir = path.join(tmpRoot, 'bin-portable');

    const res = await runAsync(
      'sh',
      [INSTALL_SH, '--install-dir', installDir, '--bin-dir', binDir, '--no-modify-path'],
      {
        ...process.env,
        VF_GITHUB_BASE: baseUrl,
        VF_NODE_DIST_BASE: `${baseUrl}/node-dist`,
        VF_FORCE_PORTABLE_NODE: '1',
      },
    );
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.ok(
      fs.existsSync(path.join(installDir, 'runtime', 'current', 'bin', 'node')),
      'portable node binary should be installed',
    );

    // Run vf with a stripped PATH (no system node) to prove wrapper uses portable node
    const verOut = execFileSync(path.join(binDir, 'vf'), ['--version'], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    }).trim();
    assert.equal(verOut, pkgVersion);
  });

  it('install.sh aborts on SHA256 mismatch without clobbering existing installation', async () => {
    const installDir = path.join(tmpRoot, 'inst-corrupt');
    const binDir = path.join(tmpRoot, 'bin-corrupt');

    // First install cleanly
    corruptSums = false;
    const okRes = await runAsync(
      'sh',
      [INSTALL_SH, '--install-dir', installDir, '--bin-dir', binDir, '--no-modify-path'],
      { ...process.env, VF_GITHUB_BASE: baseUrl },
    );
    assert.equal(okRes.status, 0, okRes.stderr);

    // Now corrupt checksums and attempt reinstall
    corruptSums = true;
    const badRes = await runAsync(
      'sh',
      [INSTALL_SH, '--install-dir', installDir, '--bin-dir', binDir, '--no-modify-path'],
      { ...process.env, VF_GITHUB_BASE: baseUrl },
    );
    assert.notEqual(badRes.status, 0, 'install should fail on SHA256 mismatch');
    assert.match(badRes.stderr, /SHA256 mismatch/);

    // Existing installation must still work
    const verOut = execFileSync(path.join(binDir, 'vf'), ['--version'], { encoding: 'utf8' }).trim();
    assert.equal(verOut, pkgVersion);
    corruptSums = false;
  });

  it('install.ps1 exists and contains required Windows installer safeguards', () => {
    const ps1 = fs.readFileSync(INSTALL_PS1, 'utf8');
    assert.ok(ps1.includes('Get-FileHash'), 'install.ps1 must verify SHA256');
    assert.ok(ps1.includes('SHASUMS256.txt'), 'install.ps1 must verify portable Node checksums');
    assert.ok(ps1.includes('vf.cmd'), 'install.ps1 must generate vf.cmd wrapper');
    assert.ok(ps1.includes('-Uninstall') || ps1.includes('$Uninstall'), 'install.ps1 must support -Uninstall');
    assert.ok(ps1.includes('Tls12'), 'install.ps1 must enable TLS 1.2 for PowerShell 5.1');
  });
});
