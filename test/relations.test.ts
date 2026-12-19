import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildSkyBlueChain } from './helpers/sky-blue-chain.js';

describe('R10 events and relations', () => {
  it('records two music uses, keeps edit out of the final, and copies compose into publish', async () => {
    const { project, shas } = await buildSkyBlueChain();
    const edit = JSON.parse(
      fs.readFileSync(path.join(project.repoDir, 'videoflow/stages/edit-01.json'), 'utf8'),
    ) as { events: Array<{ action: string; assetId?: string; role?: string }> };
    const musicRefs = edit.events.filter((event) => event.action === 'reference' && event.assetId === 'music_01');
    assert.equal(musicRefs.length >= 2, true);

    const compose = JSON.parse(
      fs.readFileSync(path.join(project.repoDir, 'videoflow/stages/compose-01.json'), 'utf8'),
    ) as { events: Array<{ action: string; path?: string; role?: string }> };
    assert.equal(compose.events.some((event) => event.action === 'derive' && event.path === 'renders/output.mp4'), true);

    const publish = JSON.parse(
      fs.readFileSync(path.join(project.repoDir, 'videoflow/stages/publish-01.json'), 'utf8'),
    ) as { events: Array<{ action: string; path?: string }> };
    assert.equal(
      publish.events.some((event) => event.action === 'copy' && event.path === 'exports/run-01/video/output.mp4'),
      true,
    );

    const voice = JSON.parse(
      fs.readFileSync(path.join(project.repoDir, 'videoflow/stages/assets-01.json'), 'utf8'),
    ) as { events: Array<{ assetId?: string; logicalSceneId?: string; sectionId?: string; stage?: string }> };
    const narration = voice.events.find((event) => event.assetId === 'voice_02');
    assert.equal(narration?.logicalSceneId, 'logical-sec_02');
    assert.equal(narration?.sectionId, 'sec_02');
    const music = voice.events.find((event) => event.assetId === 'music_01');
    assert.equal(music?.logicalSceneId, undefined);

    const editOnly = JSON.parse(
      fs.readFileSync(path.join(project.repoDir, 'videoflow/stages/edit-01.json'), 'utf8'),
    ) as { events: Array<{ action: string; path?: string }> };
    assert.equal(editOnly.events.some((event) => event.path === 'renders/output.mp4'), false);
    void shas;
  });
});
