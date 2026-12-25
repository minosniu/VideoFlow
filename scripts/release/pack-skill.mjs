import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_FILES = 512;
const MAX_FILE_BYTES = 1024 * 1024; // 1 MiB
const MAX_TOTAL_BYTES = 8 * 1024 * 1024; // 8 MiB

function readPackageVersion(cwd) {
  const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  if (typeof pkg.version !== 'string' || !pkg.version) {
    throw new Error('package.json is missing a valid version.');
  }
  return pkg.version;
}

function validateUtf8(buf, filePath) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    decoder.decode(buf);
  } catch {
    throw new Error(`Non-UTF-8 file in skill archive: ${filePath}`);
  }
}

export function packSkill({ cwd = process.cwd(), ref = 'HEAD', outDir = path.join(cwd, 'artifacts') } = {}) {
  const version = readPackageVersion(cwd);
  fs.mkdirSync(outDir, { recursive: true });
  const archiveName = `videoflow-skill-v${version}.skill`;
  const archivePath = path.join(outDir, archiveName);

  execFileSync(
    'git',
    ['archive', '--format=zip', '--prefix=videoflow/', '-o', archivePath, `${ref}:skills/videoflow`],
    { cwd, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  // List files from git ls-tree for exact content verification (zero external zip dep)
  const treeOut = execFileSync(
    'git',
    ['ls-tree', '-r', '-l', `${ref}:skills/videoflow`],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();

  const entries = treeOut
    ? treeOut.split(/\r?\n/).map((line) => {
        const match = line.match(/^\d+\s+blob\s+([0-9a-f]+)\s+(\d+)\t(.+)$/);
        if (!match) {
          throw new Error(`Unexpected git ls-tree line: ${line}`);
        }
        return {
          sha: match[1],
          size: Number(match[2]),
          relPath: match[3],
        };
      })
    : [];

  if (entries.length === 0) {
    throw new Error('Skill archive is empty.');
  }
  if (entries.length > MAX_FILES) {
    throw new Error(`Skill archive exceeds max file count (${entries.length} > ${MAX_FILES}).`);
  }

  const skillMdFiles = entries.filter((e) => path.posix.basename(e.relPath) === 'SKILL.md');
  if (skillMdFiles.length !== 1 || skillMdFiles[0].relPath !== 'SKILL.md') {
    throw new Error(
      `Skill archive must contain exactly one SKILL.md at videoflow/SKILL.md (found: ${skillMdFiles.map((e) => e.relPath).join(', ') || 'none'}).`,
    );
  }

  let totalBytes = 0;
  for (const entry of entries) {
    if (entry.size > MAX_FILE_BYTES) {
      throw new Error(`File exceeds 1 MiB limit: ${entry.relPath} (${entry.size} B).`);
    }
    totalBytes += entry.size;
    const content = execFileSync('git', ['cat-file', '-p', entry.sha], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    validateUtf8(content, entry.relPath);
  }

  if (totalBytes > MAX_TOTAL_BYTES) {
    throw new Error(`Skill archive total size exceeds 8 MiB (${totalBytes} B).`);
  }

  return {
    archivePath,
    archiveName,
    version,
    fileCount: entries.length,
    totalBytes,
  };
}

if (import.meta.url === `file://${path.resolve(process.argv[1] || '')}`) {
  const result = packSkill();
  process.stdout.write(
    `OK: ${result.archiveName} (${result.fileCount} files, ${result.totalBytes} B uncompressed)\n`,
  );
}
