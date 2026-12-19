import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildStageEvents } from '../src/relations/events.js';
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

  it('emits events for edit side outputs and merges compose options.paths with render_report outputs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-rel-issue109-'));
    try {
      fs.mkdirSync(path.join(tmp, 'artifacts'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'edit'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'renders'), { recursive: true });

      fs.writeFileSync(
        path.join(tmp, 'artifacts/edit_decisions.json'),
        JSON.stringify({
          audio: {
            narration: {
              segments: [{ asset_id: 'voice_01', start_seconds: 0, end_seconds: 5 }],
            },
          },
        }),
      );
      fs.writeFileSync(path.join(tmp, 'edit/mix.wav'), 'wav');
      fs.writeFileSync(path.join(tmp, 'edit/timing.jpg'), 'jpg');
      fs.writeFileSync(path.join(tmp, 'edit/zh.srt'), '1\n00:00:00,000 --> 00:00:01,000\n你好\n');

      fs.mkdirSync(path.join(tmp, 'videoflow', 'stages'), { recursive: true });
      const priorEvents = [
        {
          eventId: 'assets-01:1',
          action: 'generate' as const,
          inputs: [],
          path: 'assets/audio/voice_01.wav',
          assetId: 'voice_01',
          role: 'narration',
          evidence: ['artifacts/asset_manifest.json#/assets/0'],
        },
      ];
      fs.writeFileSync(
        path.join(tmp, 'videoflow/stages/assets-01.json'),
        JSON.stringify({
          format: 1,
          projectId: 'proj-issue109',
          pipeline: 'animated-explainer',
          stage: 'assets',
          attemptId: 'att-assets-01',
          changeId: 'chg-assets-01',
          taskId: 'task-assets-01',
          archiveTaskId: 'task-arch-assets-01',
          runId: 'assets-01',
          retryCount: 0,
          baseSha: '0'.repeat(40),
          events: priorEvents,
        }),
      );

      const editEvents = buildStageEvents({
        repoDir: tmp,
        stage: 'edit',
        runId: 'edit-01',
        changeId: 'chg-edit-01',
        paths: ['artifacts/edit_decisions.json', 'edit/mix.wav', 'edit/timing.jpg', 'edit/zh.srt'],
      });
      assert.equal(editEvents.some((e) => e.action === 'reference' && e.assetId === 'voice_01'), true);
      for (const rel of ['edit/mix.wav', 'edit/timing.jpg', 'edit/zh.srt']) {
        assert.equal(
          editEvents.some((e) => e.action === 'derive' && e.path === rel),
          true,
          `missing edit derive event for ${rel}`,
        );
      }
      fs.writeFileSync(
        path.join(tmp, 'videoflow/stages/edit-01.json'),
        JSON.stringify({
          format: 1,
          projectId: 'proj-issue109',
          pipeline: 'animated-explainer',
          stage: 'edit',
          attemptId: 'att-edit-01',
          changeId: 'chg-edit-01',
          taskId: 'task-edit-01',
          archiveTaskId: 'task-arch-edit-01',
          runId: 'edit-01',
          retryCount: 0,
          baseSha: '0'.repeat(40),
          events: editEvents,
        }),
      );

      fs.writeFileSync(
        path.join(tmp, 'artifacts/render_report.json'),
        JSON.stringify({ outputs: [{ path: 'renders/output.mp4' }] }),
      );
      fs.writeFileSync(path.join(tmp, 'renders/output.mp4'), 'mp4');
      fs.writeFileSync(path.join(tmp, 'renders/check.jpg'), 'jpg');
      fs.writeFileSync(path.join(tmp, 'renders/listen.wav'), 'wav');

      const composeEvents = buildStageEvents({
        repoDir: tmp,
        stage: 'compose',
        runId: 'compose-01',
        changeId: 'chg-compose-01',
        paths: ['artifacts/render_report.json', 'renders/output.mp4', 'renders/check.jpg', 'renders/listen.wav'],
      });
      const derivePaths = composeEvents.filter((e) => e.action === 'derive').map((e) => e.path);
      assert.deepEqual(derivePaths, ['renders/output.mp4', 'renders/check.jpg', 'renders/listen.wav']);
      const finalPaths = composeEvents.filter((e) => e.action === 'derive' && e.role === 'final').map((e) => e.path);
      assert.deepEqual(finalPaths, ['renders/output.mp4']);
      const mainFinal = composeEvents.find((e) => e.path === 'renders/output.mp4');
      assert.equal(mainFinal?.evidence.includes('artifacts/render_report.json#/outputs/0/path'), true);
      const checkEvent = composeEvents.find((e) => e.path === 'renders/check.jpg');
      assert.equal(checkEvent?.role, 'other');
      assert.equal(checkEvent?.evidence.includes('renders/check.jpg'), true);
      const listenEvent = composeEvents.find((e) => e.path === 'renders/listen.wav');
      assert.equal(listenEvent?.role, 'other');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
