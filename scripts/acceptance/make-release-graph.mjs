#!/usr/bin/env node
// Builds a deterministic V1..V5 release-graph acceptance repo for v0.5.5.
// Output directory defaults to a new temp directory; pass --out <dir> to choose one.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROJECT_ID = 'release-graph-v5';
const outIdx = process.argv.indexOf('--out');
const repoDir =
  outIdx >= 0 && process.argv[outIdx + 1]
    ? path.resolve(process.argv[outIdx + 1])
    : fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v055-graph-'));

if (outIdx >= 0 && fs.existsSync(repoDir)) {
  fs.rmSync(repoDir, { recursive: true, force: true });
}
fs.mkdirSync(repoDir, { recursive: true });

function git(args) {
  const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function writeFile(relPath, content) {
  const abs = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function commitAll(msg) {
  git(['add', '-A']);
  git(['commit', '-q', '-m', msg]);
  return git(['rev-parse', 'HEAD']);
}

function tagRelease(releaseId, snapshotSha, attemptId, remix) {
  const body = {
    format: 1,
    releaseId,
    projectId: PROJECT_ID,
    requestId: `req-${releaseId.toLowerCase()}`,
    snapshotSha,
    attemptId,
    finalPath: `output/${releaseId}.mp4`,
    finalSha256: sha256(`${releaseId}:${snapshotSha}`),
    bundleDigest: sha256(`bundle:${releaseId}:${snapshotSha}`),
    approvalRef: `approval-${releaseId.toLowerCase()}`,
    createdAt: new Date('2026-12-21T00:00:00Z').toISOString(),
    ...(remix ? { remix } : {}),
  };
  git(['tag', '-a', releaseId, snapshotSha, '-m', `${JSON.stringify(body)}\n`]);
}

git(['init', '-q']);
git(['config', 'user.name', 'VideoFlow Acceptance']);
git(['config', 'user.email', 'acceptance@videoflow.local']);

// V1
writeFile('assets/N1_1.wav', 'n1-1');
writeFile('assets/N1_2.wav', 'n1-2');
writeFile('artifacts/asset_manifest.json', JSON.stringify({ narration: ['assets/N1_1.wav', 'assets/N1_2.wav'] }, null, 2));
const v1Sha = commitAll('snapshot V1');
tagRelease('V1', v1Sha, 'att-v1');

// V2
writeFile('assets/shot_b.mp4', 'shot-b-v2');
const v2Sha = commitAll('snapshot V2');
tagRelease('V2', v2Sha, 'att-v2');

// V3
writeFile('assets/shot_c.mp4', 'shot-c-v3');
const v3Sha = commitAll('snapshot V3');
tagRelease('V3', v3Sha, 'att-v3');

// V4
writeFile('assets/shot_a.mp4', 'shot-a-v4');
writeFile('assets/bgm.mp3', 'bgm-v4');
const v4Sha = commitAll('snapshot V4');
tagRelease('V4', v4Sha, 'att-v4');

// V5 with remix record + result referencing V1 (narration segments), V2, V3, V4 (two assets deduplicated)
const planId = 'plan-v5';
const resultId = 'res-v5';
const planDigest = sha256('plan-v5-digest');
const recordPath = `videoflow/remixes/${planId}.json`;
const resultPath = `videoflow/remixes/${planId}/results/${resultId}.json`;

writeFile(
  recordPath,
  JSON.stringify(
    {
      format: 1,
      planId,
      planDigest,
      attemptId: 'att-v5',
      selections: [
        {
          kind: 'fullNarration',
          target: 'narration',
          sourceReleaseId: 'V1',
          sourceSha: v1Sha,
          sourcePath: 'artifacts/asset_manifest.json',
          narrationSegments: [
            { id: 'n1-1', path: 'assets/N1_1.wav' },
            { id: 'n1-2', path: 'assets/N1_2.wav' },
          ],
        },
        {
          kind: 'shotClip',
          target: 'scene-b',
          sourceReleaseId: 'V2',
          sourceSha: v2Sha,
          sourcePath: 'assets/shot_b.mp4',
        },
        {
          kind: 'shotClip',
          target: 'scene-c',
          sourceReleaseId: 'V3',
          sourceSha: v3Sha,
          sourcePath: 'assets/shot_c.mp4',
        },
        {
          kind: 'shotClip',
          target: 'scene-a',
          sourceReleaseId: 'V4',
          sourceSha: v4Sha,
          sourcePath: 'assets/shot_a.mp4',
        },
        {
          kind: 'music',
          target: 'bgm',
          sourceReleaseId: 'V4',
          sourceSha: v4Sha,
          sourcePath: 'assets/bgm.mp3',
        },
      ],
    },
    null,
    2,
  ),
);

writeFile(
  resultPath,
  JSON.stringify(
    {
      format: 1,
      planId,
      resultId,
      attemptId: 'att-v5',
      entries: [
        { target: 'n1-1', kind: 'reuse', sourceReleaseId: 'V1', sourceSha: v1Sha, sourcePath: 'assets/N1_1.wav' },
        { target: 'n1-2', kind: 'reuse', sourceReleaseId: 'V1', sourceSha: v1Sha, sourcePath: 'assets/N1_2.wav' },
        { target: 'scene-b', kind: 'inherit', sourceReleaseId: 'V2', sourceSha: v2Sha, sourcePath: 'assets/shot_b.mp4' },
        { target: 'scene-c', kind: 'reuse', sourceReleaseId: 'V3', sourceSha: v3Sha, sourcePath: 'assets/shot_c.mp4' },
        { target: 'scene-a', kind: 'reuse', sourceReleaseId: 'V4', sourceSha: v4Sha, sourcePath: 'assets/shot_a.mp4' },
        { target: 'bgm', kind: 'reuse', sourceReleaseId: 'V4', sourceSha: v4Sha, sourcePath: 'assets/bgm.mp3' },
      ],
    },
    null,
    2,
  ),
);

const v5Sha = commitAll('snapshot V5');
tagRelease('V5', v5Sha, 'att-v5', {
  planId,
  planDigest,
  resultId,
  recordPath,
  resultPath,
});

console.log(JSON.stringify({ repoDir, projectId: PROJECT_ID, releases: ['V1', 'V2', 'V3', 'V4', 'V5'] }));
