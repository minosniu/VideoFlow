import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const SRC_DIR = path.resolve(process.cwd(), 'src');

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

const REMOVED_SYMBOLS = [
  'sanitizeRelativePath',
  'sanitizeFieldName',
  'readHead',
  'readApprovalPolicy',
  'parseTrailers',
  'commitMessage',
  'listTrackedAndUntracked',
  'assertCleanIndexExcept',
  'buildOpenMontageEnv',
  'detectSelectedRenderer',
  'computeFilesDigest',
  'assertCheckpointProjectPath',
  'validateProposalCheckpointRecord',
  'computeEffectiveProposalCost',
  'loadCanonicalStageArtifacts',
  'streamFileRange',
  'node:sqlite',
];

test('v0.5.7 §7.4 dead symbols and sqlite index are absent from src/', () => {
  assert.equal(fs.existsSync(path.join(SRC_DIR, 'diagnostics.ts')), false, 'src/diagnostics.ts must be deleted');
  assert.equal(fs.existsSync(path.join(SRC_DIR, 'index', 'store.ts')), false, 'src/index/store.ts must be deleted');

  const files = listTsFiles(SRC_DIR);
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    for (const sym of REMOVED_SYMBOLS) {
      const pattern = sym.includes(':')
        ? new RegExp(sym.replace(':', '\\:'))
        : new RegExp(`\\b${sym}\\b`);
      assert.equal(
        pattern.test(content),
        false,
        `Found removed symbol "${sym}" in ${rel}`,
      );
    }
  }
});
