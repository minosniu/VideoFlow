import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export interface RemixIdealFixture {
  repoDir: string;
  homeDir: string;
  projectId: string;
  releases: Record<'V1' | 'V2' | 'V3' | 'V4', string>;
}

function git(repoDir: string, args: string[]): string {
  return execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function writeText(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, 'utf8');
}

/**
 * Lightweight synthetic `sky-ideal-050` V1..V4 chain for unit/integration tests.
 * Follows the exact ideal matrix without invoking ffmpeg.
 */
export function createRemixIdealChainFixture(): RemixIdealFixture {
  const repoDir = makeTempDir('vf-remix-ideal-repo-');
  const homeDir = makeTempDir('vf-remix-ideal-home-');
  const projectId = 'sky-ideal-050';

  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);

  const commitRelease = (
    releaseId: 'V1' | 'V2' | 'V3' | 'V4',
    scenes: Array<{ id: string; logicalSceneId: string; duration: number; clip: string; visual: string; text: string }>,
    narration: Array<{ id: string; sceneId: string; path: string; start: number; duration: number }>,
    music: { path: string; duration: number },
  ): string => {
    for (const s of scenes) {
      writeText(path.join(repoDir, s.clip), `clip:${s.clip}\n`);
      writeText(path.join(repoDir, s.visual), `visual:${s.visual}\n`);
    }
    for (const n of narration) {
      writeText(path.join(repoDir, n.path), `audio:${n.path}:${n.duration}\n`);
    }
    writeText(path.join(repoDir, music.path), `music:${music.path}:${music.duration}\n`);

    writeJson(path.join(repoDir, 'scene_plan.json'), {
      project_id: projectId,
      release_id: releaseId,
      scenes: scenes.map((s, idx) => ({
        id: s.id,
        logical_scene_id: s.logicalSceneId,
        order: idx + 1,
        duration_seconds: s.duration,
        visual: s.visual,
        clip: s.clip,
        narration_text: s.text,
      })),
    });
    writeJson(path.join(repoDir, 'asset_manifest.json'), {
      project_id: projectId,
      release_id: releaseId,
      assets: {
        shots: scenes.map((s) => ({
          scene_id: s.id,
          path: s.clip,
          thumbnail_path: s.visual,
          duration_seconds: s.duration,
        })),
        narration: narration.map((n) => ({
          id: n.id,
          scene_id: n.sceneId,
          path: n.path,
          start_seconds: n.start,
          duration_seconds: n.duration,
        })),
        music: { path: music.path, duration_seconds: music.duration },
      },
    });
    writeJson(path.join(repoDir, 'videoflow', 'identity', `${releaseId}.json`), {
      format: 1,
      projectId,
      changeId: `chg-${releaseId.toLowerCase()}`,
      runId: `run-${releaseId.toLowerCase()}`,
      mappings: scenes.map((s, idx) => ({
        logicalSceneId: s.logicalSceneId,
        sceneId: s.id,
        sectionId: `sec-${idx + 1}`,
        path: 'scene_plan.json',
        pointer: `/scenes/${idx}`,
        evidence: [`scene_plan.json#/scenes/${idx}/id`],
        order: idx + 1,
      })),
    });

    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', `release ${releaseId}`]);
    const sha = git(repoDir, ['rev-parse', 'HEAD']);
    git(repoDir, ['tag', '-a', releaseId, sha, '-m', JSON.stringify({ releaseId, projectId, snapshotSha: sha })]);
    return sha;
  };

  const V1 = commitRelease(
    'V1',
    [
      { id: 'scene-01', logicalSceneId: 'logical-01', duration: 9, clip: 'assets/A1.mp4', visual: 'assets/A1.png', text: 'Shot 1 V1' },
      { id: 'scene-02', logicalSceneId: 'logical-02', duration: 9.5, clip: 'assets/B1.mp4', visual: 'assets/B1.png', text: 'Shot 2 V1' },
      { id: 'scene-03', logicalSceneId: 'logical-03', duration: 11.5, clip: 'assets/C1.mp4', visual: 'assets/C1.png', text: 'Shot 3 V1' },
    ],
    [
      { id: 'n1-1', sceneId: 'scene-01', path: 'assets/N1_1.wav', start: 0, duration: 8.5 },
      { id: 'n1-2', sceneId: 'scene-02', path: 'assets/N1_2.wav', start: 9, duration: 9.0 },
      { id: 'n1-3', sceneId: 'scene-03', path: 'assets/N1_3.wav', start: 18.5, duration: 11.5 },
    ],
    { path: 'assets/M1.wav', duration: 30 },
  );
  const V2 = commitRelease(
    'V2',
    [
      { id: 'scene-01', logicalSceneId: 'logical-01', duration: 10, clip: 'assets/A1.mp4', visual: 'assets/A1.png', text: 'Shot 1 V2' },
      { id: 'scene-02', logicalSceneId: 'logical-02', duration: 10, clip: 'assets/B2.mp4', visual: 'assets/B2.png', text: 'Shot 2 V2' },
      { id: 'scene-03', logicalSceneId: 'logical-03', duration: 10, clip: 'assets/C1.mp4', visual: 'assets/C1.png', text: 'Shot 3 V2' },
    ],
    [
      { id: 'n2-1', sceneId: 'scene-01', path: 'assets/N2_1.wav', start: 0, duration: 9.0 },
      { id: 'n2-2', sceneId: 'scene-02', path: 'assets/N2_2.wav', start: 10, duration: 9.0 },
      { id: 'n2-3', sceneId: 'scene-03', path: 'assets/N2_3.wav', start: 20, duration: 9.0 },
    ],
    { path: 'assets/M1.wav', duration: 30 },
  );
  const V3 = commitRelease(
    'V3',
    [
      { id: 'scene-01', logicalSceneId: 'logical-01', duration: 10, clip: 'assets/A1.mp4', visual: 'assets/A1.png', text: 'Shot 1 V3' },
      { id: 'scene-02', logicalSceneId: 'logical-02', duration: 10, clip: 'assets/B3.mp4', visual: 'assets/B3.png', text: 'Shot 2 V3' },
      { id: 'scene-03', logicalSceneId: 'logical-03', duration: 10, clip: 'assets/C3.mp4', visual: 'assets/C3.png', text: 'Shot 3 V3' },
    ],
    [
      { id: 'n2-1', sceneId: 'scene-01', path: 'assets/N2_1.wav', start: 0, duration: 9.0 },
      { id: 'n2-2', sceneId: 'scene-02', path: 'assets/N2_2.wav', start: 10, duration: 9.0 },
      { id: 'n2-3', sceneId: 'scene-03', path: 'assets/N2_3.wav', start: 20, duration: 9.0 },
    ],
    { path: 'assets/M3.wav', duration: 30 },
  );
  const V4 = commitRelease(
    'V4',
    [
      { id: 'scene-01', logicalSceneId: 'logical-01', duration: 10, clip: 'assets/A1.mp4', visual: 'assets/A1.png', text: 'Shot 1 V4' },
      { id: 'scene-02', logicalSceneId: 'logical-02', duration: 10, clip: 'assets/B4.mp4', visual: 'assets/B4.png', text: 'Shot 2 V4' },
      { id: 'scene-03', logicalSceneId: 'logical-03', duration: 10, clip: 'assets/C4.mp4', visual: 'assets/C4.png', text: 'Shot 3 V4' },
    ],
    [
      { id: 'n4-1', sceneId: 'scene-01', path: 'assets/N4_1.wav', start: 0, duration: 9.0 },
      { id: 'n4-2', sceneId: 'scene-02', path: 'assets/N4_2.wav', start: 10, duration: 9.0 },
      { id: 'n4-3', sceneId: 'scene-03', path: 'assets/N4_3.wav', start: 20, duration: 9.0 },
    ],
    { path: 'assets/M4.wav', duration: 35 },
  );

  return { repoDir, homeDir, projectId, releases: { V1, V2, V3, V4 } };
}
