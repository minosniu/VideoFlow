import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { validateQueryResult } from '../src/contract/index.js';
import { git } from './helpers/archive.js';
import { buildSkyBlueChain } from './helpers/sky-blue-chain.js';
import { vf } from './helpers/archive.js';

describe('R11 trace and assets query', () => {
  it('traces scene-2 narration both ways without changing the worktree', async () => {
    const { project, shas } = await buildSkyBlueChain();
    const beforeStatus = git(project.repoDir, ['status', '--porcelain'], project.env);
    const beforeHead = git(project.repoDir, ['rev-parse', 'HEAD'], project.env);

    const traced = await vf(project, [
      'trace',
      '--repo',
      project.repoDir,
      '--at',
      shas.publish!,
      '--path',
      'assets/audio/voice_02.wav',
      '--json',
    ]);
    assert.equal(traced.exitCode, 0, traced.stderr);
    const query = validateQueryResult(JSON.parse(traced.stdout));
    assert.equal(query.snapshotSha, shas.publish);
    assert.equal(query.items.some((item) => item.path === 'assets/audio/voice_02.wav' && item.logicalSceneId === 'logical-sec_02'), true);
    assert.equal(query.items.some((item) => item.path === 'artifacts/script.json'), true);
    assert.equal(query.relations.some((item) => item.evidencePointer === '/audio/narration/segments/0/asset_id'), true);
    assert.equal(query.items.some((item) => item.path === 'renders/output.mp4'), true);
    assert.equal(query.items.some((item) => item.path === 'exports/run-01/video/output.mp4'), true);

    const produced = await vf(project, [
      'assets',
      '--repo',
      project.repoDir,
      '--at',
      shas.publish!,
      '--stage',
      'compose',
      '--relation',
      'derived',
      '--json',
    ]);
    assert.equal(produced.exitCode, 0, produced.stderr);
    const assets = validateQueryResult(JSON.parse(produced.stdout));
    assert.equal(assets.items.some((item) => item.path === 'renders/output.mp4'), true);

    assert.equal(git(project.repoDir, ['status', '--porcelain'], project.env), beforeStatus);
    assert.equal(git(project.repoDir, ['rev-parse', 'HEAD'], project.env), beforeHead);

    const pointer = git(project.repoDir, ['show', `${shas.publish}:assets/audio/voice_02.wav`], project.env);
    const oid = /oid sha256:([0-9a-f]{64})/.exec(pointer)?.[1];
    assert.ok(oid);
    fs.unlinkSync(path.join(project.repoDir, '.git', 'lfs', 'objects', oid!.slice(0, 2), oid!.slice(2, 4), oid!));
    const missing = await vf(project, [
      'trace',
      '--repo',
      project.repoDir,
      '--at',
      shas.publish!,
      '--path',
      'assets/audio/voice_02.wav',
      '--json',
    ]);
    assert.equal(missing.exitCode, 0, missing.stderr);
    const missingQuery = validateQueryResult(JSON.parse(missing.stdout));
    assert.equal(
      missingQuery.items.some((item) => item.path === 'assets/audio/voice_02.wav' && item.availability === 'missing'),
      true,
    );
    assert.equal(missingQuery.relations.length > 0, true);
  });
});
