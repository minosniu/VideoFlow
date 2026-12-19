import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { validateQueryResult } from '../src/contract/index.js';
import { vf } from './helpers/archive.js';
import { buildMultiNarrationChain } from './helpers/multi-narration-chain.js';

describe('multi-segment narration regression', () => {
  it('traces scene-2 narration through segments/1, not the first segment', async () => {
    const { project, shas } = await buildMultiNarrationChain();
    const edit = JSON.parse(
      fs.readFileSync(path.join(project.repoDir, 'videoflow/stages/edit-01.json'), 'utf8'),
    ) as { events: Array<{ action: string; assetId?: string; evidence?: string[] }> };
    const narrationRefs = edit.events.filter(
      (event) => event.action === 'reference' && event.evidence?.some((item) => item.includes('/audio/narration/segments/')),
    );
    assert.equal(
      narrationRefs.some(
        (event) =>
          event.assetId === 'voice_02' &&
          event.evidence?.includes('artifacts/edit_decisions.json#/audio/narration/segments/1/asset_id'),
      ),
      true,
    );
    assert.equal(
      narrationRefs.some(
        (event) =>
          event.assetId === 'voice_02' &&
          event.evidence?.includes('artifacts/edit_decisions.json#/audio/narration/segments/0/asset_id'),
      ),
      false,
    );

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
    assert.equal(
      query.items.some((item) => item.path === 'assets/audio/voice_02.wav' && item.logicalSceneId === 'logical-sec_02'),
      true,
    );
    assert.equal(
      query.relations.some((item) => item.evidencePointer === '/audio/narration/segments/1/asset_id'),
      true,
    );

    const first = await vf(project, [
      'trace',
      '--repo',
      project.repoDir,
      '--at',
      shas.publish!,
      '--path',
      'assets/audio/voice_01.wav',
      '--json',
    ]);
    assert.equal(first.exitCode, 0, first.stderr);
    const firstQuery = validateQueryResult(JSON.parse(first.stdout));
    assert.equal(
      firstQuery.relations.some((item) => item.evidencePointer === '/audio/narration/segments/0/asset_id'),
      true,
    );

    const third = await vf(project, [
      'trace',
      '--repo',
      project.repoDir,
      '--at',
      shas.publish!,
      '--path',
      'assets/audio/voice_03.wav',
      '--json',
    ]);
    assert.equal(third.exitCode, 0, third.stderr);
    const thirdQuery = validateQueryResult(JSON.parse(third.stdout));
    assert.equal(
      thirdQuery.relations.some((item) => item.evidencePointer === '/audio/narration/segments/2/asset_id'),
      true,
    );
  });
});
