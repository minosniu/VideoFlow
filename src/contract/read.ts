import fs from 'node:fs';
import path from 'node:path';
import { InvalidPathError } from '../errors.js';
import { readJsonFile } from './json.js';
import { inferContractKind, validateContractRecord } from './validate.js';
import type { ContractRecordKind } from './types.js';

export interface LoadedContractRecord {
  kind: ContractRecordKind;
  relPath: string;
  record: unknown;
}

function walkFiles(rootDir: string, currentDir: string, out: string[]): void {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(rootDir, abs, out);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.json')) {
      out.push(path.relative(rootDir, abs).split(path.sep).join('/'));
    }
  }
}

export function readContractTree(projectDir: string): LoadedContractRecord[] {
  const videoflowDir = path.join(projectDir, 'videoflow');
  if (!fs.existsSync(videoflowDir) || !fs.statSync(videoflowDir).isDirectory()) {
    throw new InvalidPathError(`Missing videoflow/ directory in ${projectDir}`);
  }
  const relPaths: string[] = [];
  walkFiles(videoflowDir, videoflowDir, relPaths);
  relPaths.sort();
  const loaded: LoadedContractRecord[] = [];
  for (const rel of relPaths) {
    const kind = inferContractKind(rel);
    if (kind === null) {
      continue;
    }
    const abs = path.join(videoflowDir, rel);
    const record = validateContractRecord(kind, readJsonFile(abs));
    loaded.push({ kind, relPath: `videoflow/${rel}`, record });
  }
  return loaded;
}

export function readContractFixtureDir(fixtureDir: string): LoadedContractRecord[] {
  if (!fs.existsSync(fixtureDir) || !fs.statSync(fixtureDir).isDirectory()) {
    throw new InvalidPathError(`Missing contract fixture directory ${fixtureDir}`);
  }
  const relPaths: string[] = [];
  walkFiles(fixtureDir, fixtureDir, relPaths);
  relPaths.sort();
  const loaded: LoadedContractRecord[] = [];
  for (const rel of relPaths) {
    const kind = inferContractKind(rel);
    if (kind === null) {
      continue;
    }
    const record = validateContractRecord(kind, readJsonFile(path.join(fixtureDir, rel)));
    loaded.push({ kind, relPath: rel, record });
  }
  return loaded;
}
