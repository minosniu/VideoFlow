import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hashFile } from '../src/cas.js';
import { runCli } from '../src/cli.js';
import { createEngine } from '../src/engine.js';
import {
  ASSET_MANIFEST_REL,
  clipRelPath,
  createLocalExplainerExecutor,
  SUBTITLES_SRT_REL,
  type LocalExplainerDeps,
} from '../src/local-explainer.js';
import { FINAL_MP4_REL, type RunCommand } from '../src/local-media.js';
import {
  DEPENDENCY_INDEX_JSON_REL,
  deriveScenePlan,
  INCREMENTAL_EDITS_JSON_REL,
  parseSmokeScript,
  writeScriptArtifacts,
} from '../src/local-script.js';
import { loadProjectMetadata } from '../src/snapshot.js';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeDeterministicWav(outPath: string, seedText: string, durationMs = 600): void {
  const sampleRate = 44_100;
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = Math.max(100, Math.round((sampleRate * durationMs) / 1000));
  const dataSize = numSamples * numChannels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  const hash = createHash('sha256').update(seedText).digest();
  const freq = 220 + (hash[0]! % 440);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 12_000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buf);
}

/**
 * Deterministic, input-sensitive offline FFmpeg/FFprobe fixture.
 * Produces deterministic bytes derived strictly from the input file contents and args,
 * with zero external calls or real encoding overhead.
 */
function createDeterministicMediaDeps(): LocalExplainerDeps {
  const runCommand: RunCommand = (bin, args) => {
    if (bin.includes('ffprobe')) {
      const target = args[args.length - 1]!;
      if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
        return { status: 1, stdout: '', stderr: 'invalid media' };
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          streams: [
            { codec_type: 'video', codec_name: 'h264' },
            { codec_type: 'audio', codec_name: 'aac' },
          ],
          format: { duration: '3.000' },
        }),
        stderr: '',
      };
    }

    // Decode verification: ffmpeg -v error -i <file> -f null -
    if (args.includes('-f') && args.includes('null')) {
      const idx = args.indexOf('-i');
      const target = idx >= 0 ? args[idx + 1]! : '';
      if (!target || !fs.existsSync(target) || fs.statSync(target).size === 0) {
        return { status: 1, stdout: '', stderr: 'decode failed' };
      }
      return { status: 0, stdout: '', stderr: '' };
    }

    // Clip or final compose: hash all input files + relevant filter/duration args
    const outPath = args[args.length - 1]!;
    const hasher = createHash('sha256');
    for (let i = 0; i < args.length - 1; i += 1) {
      const arg = args[i]!;
      if (arg === '-i' && args[i + 1]) {
        const inputPath = args[i + 1]!;
        if (inputPath.endsWith('concat.txt')) {
          const listText = fs.readFileSync(inputPath, 'utf8');
          const lines = listText
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.startsWith("file '"));
          for (const line of lines) {
            const clipPath = line.slice(6, -1).replaceAll("'\\''", "'");
            hasher.update('clip:');
            hasher.update(fs.readFileSync(clipPath));
          }
        } else {
          hasher.update('input:');
          hasher.update(fs.readFileSync(inputPath));
        }
        i += 1;
      } else if (arg === '-t' || arg === '-filter_complex') {
        hasher.update(`${arg}:${args[i + 1] ?? ''}`);
        i += 1;
      } else if (arg === '-vf') {
        const vf = args[i + 1] ?? '';
        // If subtitles filter references an SRT file, hash its content rather than its path
        const m = /subtitles='([^']+)'/.exec(vf);
        if (m?.[1]) {
          const srtPath = m[1].replaceAll('\\:', ':').replaceAll("\\'", "'");
          hasher.update('srt:');
          hasher.update(fs.readFileSync(srtPath));
        } else {
          hasher.update(`vf:${vf}`);
        }
        i += 1;
      }
    }
    const digestHex = hasher.digest('hex');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(`VFMP4:${digestHex}\n`, 'utf8'));
    return { status: 0, stdout: '', stderr: '' };
  };

  return {
    which: (cmd) => `/fake/bin/${cmd}`,
    encoders: () => 'V..... libx264\nA..... aac\n',
    filters: () => '... subtitles V->V\n',
    runCommand,
    synthesizeSpeech: ({ text, outWavPath }) => {
      writeDeterministicWav(outWavPath, text, 600);
    },
  };
}

const FIVE_SHOT_SCRIPT_JSON = JSON.stringify({
  topic: '太阳系五镜头科普',
  scenes: [
    {
      id: 'scene_01',
      narration: '第一镜头：清晨的蓝天与白云。',
      visual: '清晨蓝天与薄云',
      duration_ms: 800,
      asset_id: 'still_sky',
    },
    {
      id: 'scene_02',
      narration: '第二镜头：炙热的太阳光芒。',
      visual: '正午金色太阳',
      duration_ms: 800,
      asset_id: 'still_sun',
    },
    {
      id: 'scene_03',
      narration: '第三镜头：蔚蓝地球的地平线。',
      visual: '白昼地球大气层',
      duration_ms: 800,
      asset_id: 'still_earth',
    },
    {
      id: 'scene_04',
      narration: '第四镜头：大气散射形成蔚蓝天空。',
      visual: '高空云海与阳光',
      duration_ms: 800,
      asset_id: 'still_sky',
    },
    {
      id: 'scene_05',
      narration: '第五镜头：守护我们的蓝色星球。',
      visual: '太空视角地球全景',
      duration_ms: 800,
      asset_id: 'still_earth',
    },
  ],
});

async function setupFiveShotProject(homeDir: string, projectId: string) {
  const engine = createEngine({ homeDir, repoDir: REPO_DIR });
  await engine.initProject(projectId, 'animated-explainer');
  const projectDir = path.join(homeDir, 'projects', projectId);
  fs.writeFileSync(path.join(projectDir, 'brief.txt'), '太阳系五镜头科普\n', 'utf8');

  const script = parseSmokeScript(FIVE_SHOT_SCRIPT_JSON, { minScenes: 2, maxScenes: 5 });
  const plan = deriveScenePlan(script);
  writeScriptArtifacts(projectDir, script, plan);
  await engine.createSnapshot(projectId, 'base-5-shots');

  const deps = createDeterministicMediaDeps();
  const initialPreview = await engine.previewIncremental(projectId, {});
  const initialExec = await engine.executeIncremental(projectId, {}, initialPreview.digest, {
    deps,
  });
  return { engine, projectDir, deps, initialExec };
}

describe('T10 incremental dependency index and execution', () => {
  it('5-shot fixture: editing shot 3 visual rebuilds only image_03, clip_03, manifest, compose; other shots and all WAV/captions hashes unchanged; preview writes nothing', async () => {
    const homeDir = makeTempDir('vf-t10-five-shot-');
    try {
      const { engine, projectDir, deps, initialExec } = await setupFiveShotProject(
        homeDir,
        'demo-5shot',
      );
      assert.equal(initialExec.callCounts['image:scene_03'], 1);
      assert.equal(initialExec.callCounts['voice:scene_03'], 1);
      assert.equal(initialExec.callCounts['clip:scene_03'], 1);
      assert.equal(initialExec.callCounts['compose'], 1);

      const beforeHashes = { ...initialExec.outputHashes };
      const beforeFiles = fs.readdirSync(path.join(projectDir, 'metadata')).sort();

      const edit = {
        shots: [{ id: 'scene_03', visual: '夜晚星空下的地球微光' }],
      };
      const preview = await engine.previewIncremental('demo-5shot', edit);

      // Preview must be strictly read-only
      const afterPreviewFiles = fs.readdirSync(path.join(projectDir, 'metadata')).sort();
      assert.deepEqual(afterPreviewFiles, beforeFiles);
      assert.equal(preview.indexStatus, 'valid');

      const stepMap = new Map(preview.steps.map((s) => [s.nodeId, s.action]));
      assert.equal(stepMap.get('image:scene_03'), 'rebuild');
      assert.equal(stepMap.get('image:scene_01'), 'reuse');
      assert.equal(stepMap.get('image:scene_02'), 'reuse');
      assert.equal(stepMap.get('image:scene_04'), 'reuse');
      assert.equal(stepMap.get('image:scene_05'), 'reuse');
      for (const id of ['scene_01', 'scene_02', 'scene_03', 'scene_04', 'scene_05']) {
        assert.equal(stepMap.get(`voice:${id}`), 'reuse');
      }
      assert.equal(stepMap.get('clip:scene_03'), 'conditional');
      assert.equal(stepMap.get('clip:scene_01'), 'reuse');
      assert.equal(stepMap.get('captions'), 'reuse');
      assert.equal(stepMap.get('manifest'), 'rebuild');
      assert.equal(stepMap.get('compose'), 'conditional');

      const exec = await engine.executeIncremental('demo-5shot', edit, preview.digest, { deps });
      assert.equal(exec.callCounts['image:scene_03'], 1);
      assert.equal(exec.callCounts['clip:scene_03'], 1);
      assert.equal(exec.callCounts['manifest'], 1);
      assert.equal(exec.callCounts['compose'], 1);

      for (const id of ['scene_01', 'scene_02', 'scene_04', 'scene_05']) {
        assert.equal(exec.callCounts[`image:${id}`], 0);
        assert.equal(exec.callCounts[`clip:${id}`], 0);
      }
      for (const id of ['scene_01', 'scene_02', 'scene_03', 'scene_04', 'scene_05']) {
        assert.equal(exec.callCounts[`voice:${id}`], 0);
      }
      assert.equal(exec.callCounts['captions'], 0);

      // Hash comparisons
      assert.notEqual(
        exec.outputHashes['assets/generated/scene_03_still_earth.ppm'],
        beforeHashes['assets/generated/scene_03_still_earth.ppm'],
      );
      assert.notEqual(exec.outputHashes[clipRelPath('scene_03')], beforeHashes[clipRelPath('scene_03')]);
      assert.notEqual(exec.outputHashes[FINAL_MP4_REL], beforeHashes[FINAL_MP4_REL]);

      for (const rel of [
        'assets/generated/scene_01_still_sky.ppm',
        'assets/generated/scene_02_still_sun.ppm',
        'assets/generated/scene_04_still_sky.ppm',
        'assets/generated/scene_05_still_earth.ppm',
        'assets/audio/scene_01.wav',
        'assets/audio/scene_02.wav',
        'assets/audio/scene_03.wav',
        'assets/audio/scene_04.wav',
        'assets/audio/scene_05.wav',
        clipRelPath('scene_01'),
        clipRelPath('scene_02'),
        clipRelPath('scene_04'),
        clipRelPath('scene_05'),
        SUBTITLES_SRT_REL,
      ]) {
        assert.equal(exec.outputHashes[rel], beforeHashes[rel], `expected ${rel} hash unchanged`);
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('music replacement only runs compose; repeat with no changes has zero generation calls', async () => {
    const homeDir = makeTempDir('vf-t10-music-');
    try {
      const { engine, projectDir, deps, initialExec } = await setupFiveShotProject(
        homeDir,
        'demo-music',
      );
      const bgm1Rel = 'assets/audio/bgm_1.wav';
      const bgm2Rel = 'assets/audio/bgm_2.wav';
      writeDeterministicWav(path.join(projectDir, bgm1Rel), 'bgm-track-one', 1000);
      writeDeterministicWav(path.join(projectDir, bgm2Rel), 'bgm-track-two', 1000);

      // Apply bgm1
      const p1 = await engine.previewIncremental('demo-music', {
        music: { path: bgm1Rel, volume: 0.25 },
      });
      const e1 = await engine.executeIncremental(
        'demo-music',
        { music: { path: bgm1Rel, volume: 0.25 } },
        p1.digest,
        { deps },
      );
      assert.equal(e1.callCounts['compose'], 1);
      for (const [nodeId, count] of Object.entries(e1.callCounts)) {
        if (nodeId !== 'compose') {
          assert.equal(count, 0, `expected ${nodeId} not called on music change`);
        }
      }
      assert.notEqual(e1.outputHashes[FINAL_MP4_REL], initialExec.outputHashes[FINAL_MP4_REL]);

      // Replace with bgm2
      const p2 = await engine.previewIncremental('demo-music', {
        music: { path: bgm2Rel, volume: 0.25 },
      });
      const e2 = await engine.executeIncremental(
        'demo-music',
        { music: { path: bgm2Rel, volume: 0.25 } },
        p2.digest,
        { deps },
      );
      assert.equal(e2.callCounts['compose'], 1);
      assert.notEqual(e2.outputHashes[FINAL_MP4_REL], e1.outputHashes[FINAL_MP4_REL]);

      // Repeat with no changes -> 0 calls, no new snapshot
      const p3 = await engine.previewIncremental('demo-music', {});
      const e3 = await engine.executeIncremental('demo-music', {}, p3.digest, { deps });
      const totalCalls = Object.values(e3.callCounts).reduce((a, b) => a + b, 0);
      assert.equal(totalCalls, 0);
      assert.equal(e3.snapshot, null);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('rejects stale confirmation digest before any generation runs', async () => {
    const homeDir = makeTempDir('vf-t10-stale-');
    try {
      const { engine, projectDir, deps } = await setupFiveShotProject(homeDir, 'demo-stale');
      const edit = { shots: [{ id: 'scene_03', visual: '新画面' }] };
      const preview = await engine.previewIncremental('demo-stale', edit);

      // Mutate workspace after preview
      fs.writeFileSync(path.join(projectDir, 'assets/generated/scene_01_still_sky.ppm'), 'corrupt');

      let executed = 0;
      await assert.rejects(
        () =>
          engine.executeIncremental('demo-stale', edit, preview.digest, {
            deps,
            hooks: {
              onNodeExecute: () => {
                executed += 1;
              },
            },
          }),
        /STALE_PLAN|stale/i,
      );
      assert.equal(executed, 0);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('handles missing/legacy index and corrupt index safely, and identical repair stops propagation', async () => {
    const homeDir = makeTempDir('vf-t10-legacy-');
    try {
      const { engine, projectDir, deps, initialExec } = await setupFiveShotProject(
        homeDir,
        'demo-legacy',
      );

      // 1. Identical repair: delete scene_02 image under valid index -> only image:scene_02 runs, clip/manifest/compose reuse
      const img2Rel = 'assets/generated/scene_02_still_sun.ppm';
      fs.rmSync(path.join(projectDir, img2Rel));
      const pRepair = await engine.previewIncremental('demo-legacy', {});
      const repairMap = new Map(pRepair.steps.map((s) => [s.nodeId, s.action]));
      assert.equal(repairMap.get('image:scene_02'), 'rebuild');
      assert.equal(repairMap.get('clip:scene_02'), 'conditional');
      assert.equal(repairMap.get('compose'), 'conditional');

      const eRepair = await engine.executeIncremental('demo-legacy', {}, pRepair.digest, { deps });
      assert.equal(eRepair.callCounts['image:scene_02'], 1);
      assert.equal(eRepair.callCounts['clip:scene_02'], 0);
      assert.equal(eRepair.callCounts['manifest'], 0);
      assert.equal(eRepair.callCounts['compose'], 0);
      assert.equal(eRepair.outputHashes[img2Rel], initialExec.outputHashes[img2Rel]);

      // 2. Corrupt index + missing v0.2.0 clips -> warns, reconstructs verified nodes from snapshot, rebuilds only missing clips + compose
      fs.writeFileSync(path.join(projectDir, DEPENDENCY_INDEX_JSON_REL), '{corrupt json', 'utf8');
      fs.rmSync(path.join(projectDir, 'renders', 'clips'), { recursive: true, force: true });
      const pCorrupt = await engine.previewIncremental('demo-legacy', {});
      assert.equal(pCorrupt.indexStatus, 'reconstructed');
      assert.ok(pCorrupt.warnings.length > 0);
      const corruptMap = new Map(pCorrupt.steps.map((s) => [s.nodeId, s.action]));
      assert.equal(corruptMap.get('image:scene_01'), 'reuse');
      assert.equal(corruptMap.get('voice:scene_01'), 'reuse');
      assert.equal(corruptMap.get('clip:scene_01'), 'rebuild');
      assert.equal(corruptMap.get('compose'), 'rebuild');

      const eCorrupt = await engine.executeIncremental('demo-legacy', {}, pCorrupt.digest, {
        deps,
      });
      assert.equal(eCorrupt.callCounts['image:scene_01'], 0);
      assert.equal(eCorrupt.callCounts['voice:scene_01'], 0);
      assert.equal(eCorrupt.callCounts['clip:scene_01'], 1);
      assert.equal(eCorrupt.callCounts['compose'], 1);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('preserves original snapshot on failure, recovers journal, and matches clean full build', async () => {
    const homeDir = makeTempDir('vf-t10-recover-');
    try {
      const { engine, projectDir, deps } = await setupFiveShotProject(homeDir, 'demo-recover');
      const headBefore = loadProjectMetadata(projectDir).headSnapshotId;
      const finalHashBefore = await hashFile(path.join(projectDir, FINAL_MP4_REL));

      const edit = { shots: [{ id: 'scene_03', visual: '故障恢复测试画面' }] };
      const p1 = await engine.previewIncremental('demo-recover', edit);

      // Simulate crash mid-workspace-replace
      await assert.rejects(
        () =>
          engine.executeIncremental('demo-recover', edit, p1.digest, {
            deps,
            hooks: {
              onAfterPartialWorkspaceReplace: () => {
                throw new Error('simulated crash mid-replace');
              },
            },
          }),
        /simulated crash mid-replace/,
      );

      // Original HEAD and final.mp4 must be completely preserved
      assert.equal(loadProjectMetadata(projectDir).headSnapshotId, headBefore);
      assert.equal(await hashFile(path.join(projectDir, FINAL_MP4_REL)), finalHashBefore);

      // Retry after recovery
      const p2 = await engine.previewIncremental('demo-recover', edit);
      const e2 = await engine.executeIncremental('demo-recover', edit, p2.digest, { deps });
      assert.notEqual(e2.snapshot?.id, headBefore);

      // Compare against a clean full build of the same edited script
      const cleanEngine = createEngine({ homeDir, repoDir: REPO_DIR });
      await cleanEngine.initProject('demo-clean', 'animated-explainer');
      const cleanDir = path.join(homeDir, 'projects', 'demo-clean');
      fs.writeFileSync(path.join(cleanDir, 'brief.txt'), '太阳系五镜头科普\n', 'utf8');
      const baseScript = parseSmokeScript(FIVE_SHOT_SCRIPT_JSON, { minScenes: 2, maxScenes: 5 });
      baseScript.scenes[2]!.visual = '故障恢复测试画面';
      writeScriptArtifacts(cleanDir, baseScript, deriveScenePlan(baseScript));
      await cleanEngine.createSnapshot('demo-clean', 'clean-base');
      const pClean = await cleanEngine.previewIncremental('demo-clean', {});
      const eClean = await cleanEngine.executeIncremental('demo-clean', {}, pClean.digest, {
        deps,
      });

      assert.equal(e2.outputHashes[FINAL_MP4_REL], eClean.outputHashes[FINAL_MP4_REL]);
      assert.equal(
        e2.outputHashes['assets/generated/scene_03_still_earth.ppm'],
        eClean.outputHashes['assets/generated/scene_03_still_earth.ppm'],
      );
      assert.equal(e2.outputHashes[SUBTITLES_SRT_REL], eClean.outputHashes[SUBTITLES_SRT_REL]);
      assert.ok(fs.existsSync(path.join(projectDir, INCREMENTAL_EDITS_JSON_REL)));
      assert.ok(fs.existsSync(path.join(projectDir, ASSET_MANIFEST_REL)));
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('revalidates safely after checkout and rejects invalid shot IDs', async () => {
    const homeDir = makeTempDir('vf-t10-checkout-');
    try {
      const { engine, deps, initialExec } = await setupFiveShotProject(homeDir, 'demo-checkout');
      const snapV1 = initialExec.snapshot!.id;

      // Reject unknown & duplicate shot IDs
      await assert.rejects(
        () => engine.previewIncremental('demo-checkout', { shots: [{ id: 'scene_99', visual: 'x' }] }),
        /Unknown shot id/,
      );
      await assert.rejects(
        () =>
          engine.previewIncremental('demo-checkout', {
            shots: [
              { id: 'scene_01', visual: 'a' },
              { id: 'scene_01', visual: 'b' },
            ],
          }),
        /Duplicate shot id/,
      );

      // Apply edit -> v2
      const pEdit = await engine.previewIncremental('demo-checkout', {
        shots: [{ id: 'scene_03', visual: 'v2画面' }],
      });
      await engine.executeIncremental(
        'demo-checkout',
        { shots: [{ id: 'scene_03', visual: 'v2画面' }] },
        pEdit.digest,
        { deps },
      );

      // Checkout back to v1 (drops stageRecords)
      const plan = await engine.planCheckout('demo-checkout', snapV1);
      await engine.applyCheckout('demo-checkout', snapV1, plan.target.assets);

      // Revalidate after checkout: v1 index is still valid and no rebuild needed
      const pAfter = await engine.previewIncremental('demo-checkout', {});
      assert.equal(pAfter.indexStatus, 'valid');
      assert.ok(pAfter.steps.every((s) => s.action === 'reuse'));
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('Blocker 1 regression: reconstructing index after visual edit or music add does not reuse wrong outputs on revert/removal', async () => {
    const homeDir = makeTempDir('vf-t10-b1-');
    try {
      const { engine, projectDir, deps, initialExec } = await setupFiveShotProject(
        homeDir,
        'demo-b1',
      );
      const origImg3Hash = initialExec.outputHashes['assets/generated/scene_03_still_earth.ppm'];
      const origFinalHash = initialExec.outputHashes[FINAL_MP4_REL];

      // 1a. Edit scene_03 visual to 夜景, corrupt index, then revert to original visual
      const pNight = await engine.previewIncremental('demo-b1', {
        shots: [{ id: 'scene_03', visual: '夜景' }],
      });
      await engine.executeIncremental(
        'demo-b1',
        { shots: [{ id: 'scene_03', visual: '夜景' }] },
        pNight.digest,
        { deps },
      );

      fs.writeFileSync(path.join(projectDir, DEPENDENCY_INDEX_JSON_REL), '{corrupt', 'utf8');

      const pRevert = await engine.previewIncremental('demo-b1', {
        shots: [{ id: 'scene_03', visual: '白昼地球大气层' }],
      });
      assert.equal(pRevert.indexStatus, 'reconstructed');
      const eRevert = await engine.executeIncremental(
        'demo-b1',
        { shots: [{ id: 'scene_03', visual: '白昼地球大气层' }] },
        pRevert.digest,
        { deps },
      );
      assert.equal(eRevert.callCounts['image:scene_03'], 1);
      assert.equal(
        eRevert.outputHashes['assets/generated/scene_03_still_earth.ppm'],
        origImg3Hash,
      );
      assert.equal(eRevert.outputHashes[FINAL_MP4_REL], origFinalHash);

      // 1b. Add BGM, corrupt index, then remove BGM (music: null)
      const bgmRel = 'assets/audio/bgm_b1.wav';
      writeDeterministicWav(path.join(projectDir, bgmRel), 'bgm-b1-seed', 1000);
      const pBgm = await engine.previewIncremental('demo-b1', {
        music: { path: bgmRel, volume: 0.25 },
      });
      await engine.executeIncremental(
        'demo-b1',
        { music: { path: bgmRel, volume: 0.25 } },
        pBgm.digest,
        { deps },
      );

      fs.writeFileSync(path.join(projectDir, DEPENDENCY_INDEX_JSON_REL), '{corrupt', 'utf8');

      const pRemove = await engine.previewIncremental('demo-b1', { music: null });
      assert.equal(pRemove.indexStatus, 'reconstructed');
      const eRemove = await engine.executeIncremental(
        'demo-b1',
        { music: null },
        pRemove.digest,
        { deps },
      );
      assert.equal(eRemove.callCounts['compose'], 1);
      assert.equal(eRemove.outputHashes[FINAL_MP4_REL], origFinalHash);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('Blocker 2 regression: hand-edited dependency_index.json is never trusted even when baseSnapshotId matches HEAD', async () => {
    const homeDir = makeTempDir('vf-t10-b2-');
    try {
      const { engine, projectDir } = await setupFiveShotProject(homeDir, 'demo-b2');
      const headId = loadProjectMetadata(projectDir).headSnapshotId;
      const indexPath = path.join(projectDir, DEPENDENCY_INDEX_JSON_REL);
      const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
        baseSnapshotId: string | null;
        nodes: Array<{ id: string; inputs: Record<string, unknown> }>;
      };
      idx.baseSnapshotId = headId;
      const img3Node = idx.nodes.find((n) => n.id === 'image:scene_03')!;
      img3Node.inputs.visual = 'TAMPERED NIGHT';
      fs.writeFileSync(indexPath, `${JSON.stringify(idx, null, 2)}\n`, 'utf8');

      const preview = await engine.previewIncremental('demo-b2', {
        shots: [{ id: 'scene_03', visual: 'TAMPERED NIGHT' }],
      });
      assert.notEqual(preview.indexStatus, 'valid');
      assert.ok(preview.warnings.length > 0);
      const img3Step = preview.steps.find((s) => s.nodeId === 'image:scene_03')!;
      assert.equal(img3Step.action, 'rebuild');
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('Blocker 3 regression: real child-process hard exit leaves journal that createSnapshot/applyCheckout recover cleanly without undoing checkout', async () => {
    const homeDir = makeTempDir('vf-t10-b3-');
    try {
      const { engine, projectDir, deps, initialExec } = await setupFiveShotProject(
        homeDir,
        'demo-b3',
      );
      const baseSnapId = initialExec.snapshot!.id;
      const baseImg3Hash = await hashFile(
        path.join(projectDir, 'assets/generated/scene_03_still_earth.ppm'),
      );

      // Spawn a real child process that hard-exits (process.exit(1)) mid-workspace-replace
      const edit = { shots: [{ id: 'scene_03', visual: '子进程硬退出测试' }] };
      const preview = await engine.previewIncremental('demo-b3', edit);

      const childScript = `
        import { createEngine } from '${path.join(REPO_DIR, 'dist/engine.js').replaceAll('\\', '/')}';
        import fs from 'node:fs';
        import path from 'node:path';
        const engine = createEngine({ homeDir: ${JSON.stringify(homeDir)}, repoDir: ${JSON.stringify(REPO_DIR)} });
        await engine.executeIncremental('demo-b3', ${JSON.stringify(edit)}, ${JSON.stringify(preview.digest)}, {
          deps: {
            which: (cmd) => '/fake/bin/' + cmd,
            encoders: () => 'V..... libx264\\nA..... aac\\n',
            filters: () => '... subtitles V->V\\n',
            runCommand: (bin, args) => {
              if (bin.includes('ffprobe')) {
                return { status: 0, stdout: JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264' }, { codec_type: 'audio', codec_name: 'aac' }], format: { duration: '3.000' } }), stderr: '' };
              }
              if (args.includes('-f') && args.includes('null')) return { status: 0, stdout: '', stderr: '' };
              const out = args[args.length - 1];
              fs.mkdirSync(path.dirname(out), { recursive: true });
              fs.writeFileSync(out, 'CHILD_FAKE_MP4');
              return { status: 0, stdout: '', stderr: '' };
            },
          },
          hooks: {
            onAfterPartialWorkspaceReplace: () => {
              process.exit(1);
            },
          },
        });
      `;

      let childFailed = false;
      try {
        execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
          stdio: 'pipe',
        });
      } catch {
        childFailed = true;
      }
      assert.equal(childFailed, true);

      // Journal must exist after hard exit; createSnapshot must recover it before snapshotting
      const snapAfterCrash = await engine.createSnapshot('demo-b3', 'after-crash-check');
      assert.equal(
        await hashFile(path.join(projectDir, 'assets/generated/scene_03_still_earth.ppm')),
        baseImg3Hash,
      );
      assert.equal(
        snapAfterCrash.assets['assets/generated/scene_03_still_earth.ppm'],
        baseImg3Hash,
      );

      // Checkout base snapshot and run executeIncremental -> HEAD must NOT jump back
      const plan = await engine.planCheckout('demo-b3', baseSnapId);
      await engine.applyCheckout('demo-b3', baseSnapId, plan.target.assets);
      const pNoop = await engine.previewIncremental('demo-b3', {});
      await engine.executeIncremental('demo-b3', {}, pNoop.digest, { deps });
      assert.equal(loadProjectMetadata(projectDir).headSnapshotId, baseSnapId);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('Blocker 4 & 5 regression: incremental edit on real T9 animated-explainer-local matches T9 full build, and manual createSnapshot + no-op does not regenerate TTS', async () => {
    const homeDir = makeTempDir('vf-t10-b45-');
    try {
      const deps = createDeterministicMediaDeps();
      const threeShotJson = (scene3Visual: string) =>
        JSON.stringify({
          topic: '天空为什么是蓝色的',
          scenes: [
            {
              id: 'scene_01',
              narration: '第一镜头：抬头仰望蔚蓝的天空。',
              visual: '清晨蓝天',
              duration_ms: 800,
              asset_id: 'still_sky',
            },
            {
              id: 'scene_02',
              narration: '第二镜头：阳光穿过大气层发生散射。',
              visual: '金色太阳',
              duration_ms: 800,
              asset_id: 'still_sun',
            },
            {
              id: 'scene_03',
              narration: '第三镜头：短波蓝光更容易被散射。',
              visual: scene3Visual,
              duration_ms: 800,
              asset_id: 'still_earth',
            },
          ],
        });

      const runRealT9 = async (projectId: string, scene3Visual: string) => {
        const engine = createEngine({ homeDir, repoDir: REPO_DIR });
        await engine.initProject(projectId, 'animated-explainer-local', {
          brief: '天空为什么是蓝色的',
        });
        const executor = createLocalExplainerExecutor({
          pathEnv: process.env.PATH ?? '',
          deps: {
            ...deps,
            proveIsolation: async () => ({
              networkIsolation: {
                confirmed: true,
                detail: 'offline test fixture',
              },
              localWeights: {
                confirmed: true,
                detail: 'offline test fixture',
                model: 'qwen3.5:9b',
                manifestPath: '/fake/manifest',
                totalBytes: 1024,
              },
              listenerOwnership: {
                confirmed: true,
                detail: 'offline test fixture',
                address: '127.0.0.1:11434',
                pid: 1,
                command: 'ollama',
              },
              cloudDisabled: {
                confirmed: true,
                detail: 'offline test fixture',
              },
            }),
            runAgent: async ({ profile }) => {
              const outIdx = profile.args.indexOf('-o');
              const outFile = profile.args[outIdx + 1]!;
              fs.writeFileSync(outFile, threeShotJson(scene3Visual), 'utf8');
              return { exitCode: 0, aborted: false, durationMs: 1 };
            },
          },
        });
        await engine.runLocalWorkflow(projectId, executor);
        return { engine, projectDir: path.join(homeDir, 'projects', projectId) };
      };

      // Build T9 project with original visual, then edit scene_03 incrementally
      const { engine, projectDir } = await runRealT9('t9-inc', '白昼地球');
      const pEdit = await engine.previewIncremental('t9-inc', {
        shots: [{ id: 'scene_03', visual: '夜晚地球' }],
      });
      const eEdit = await engine.executeIncremental(
        't9-inc',
        { shots: [{ id: 'scene_03', visual: '夜晚地球' }] },
        pEdit.digest,
        { deps },
      );

      // Build clean T9 full build with the edited visual
      const { projectDir: cleanDir } = await runRealT9('t9-clean', '夜晚地球');

      // Blocker 4: incremental output must match real T9 full build byte-for-byte
      assert.equal(
        eEdit.outputHashes['assets/generated/scene_03_still_earth.ppm'],
        await hashFile(path.join(cleanDir, 'assets/generated/scene_03_still_earth.ppm')),
      );
      assert.equal(
        eEdit.outputHashes[FINAL_MP4_REL],
        await hashFile(path.join(cleanDir, FINAL_MP4_REL)),
      );

      // Blocker 5: manual createSnapshot followed by no-op must reuse everything (0 TTS calls)
      await engine.createSnapshot('t9-inc', 'manual-snap');
      const pNoop = await engine.previewIncremental('t9-inc', {});
      const eNoop = await engine.executeIncremental('t9-inc', {}, pNoop.digest, { deps });
      const totalCalls = Object.values(eNoop.callCounts).reduce((a, b) => a + b, 0);
      assert.equal(totalCalls, 0);
      assert.ok(fs.existsSync(path.join(projectDir, FINAL_MP4_REL)));
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('s8.mjs regression: manual snapshots cannot launder a tampered index (all 3 cases match clean build) while normal manual snapshot no-op has 0 calls', async () => {
    const homeDir = makeTempDir('vf-t10-s8-');
    try {
      const deps = createDeterministicMediaDeps();
      const nightVisual = '夜晚星空下的地球微光';

      // Build clean reference for nightVisual
      const cleanEngine = createEngine({ homeDir, repoDir: REPO_DIR });
      await cleanEngine.initProject('s8-clean', 'animated-explainer');
      const cleanDir = path.join(homeDir, 'projects', 's8-clean');
      fs.writeFileSync(path.join(cleanDir, 'brief.txt'), '太阳系五镜头科普\n', 'utf8');
      const cleanScript = parseSmokeScript(FIVE_SHOT_SCRIPT_JSON, { minScenes: 2, maxScenes: 5 });
      cleanScript.scenes[2]!.visual = nightVisual;
      writeScriptArtifacts(cleanDir, cleanScript, deriveScenePlan(cleanScript));
      await cleanEngine.createSnapshot('s8-clean', 'base');
      const pClean = await cleanEngine.previewIncremental('s8-clean', {});
      const eClean = await cleanEngine.executeIncremental('s8-clean', {}, pClean.digest, { deps });
      const cleanImg3 = eClean.outputHashes['assets/generated/scene_03_still_earth.ppm'];
      const cleanFinal = eClean.outputHashes[FINAL_MP4_REL];

      const runCase = async (
        projectId: string,
        tamperFn: (engine: ReturnType<typeof createEngine>, projectDir: string) => Promise<void>,
      ) => {
        const { engine, projectDir } = await setupFiveShotProject(homeDir, projectId);
        await tamperFn(engine, projectDir);
        const p = await engine.previewIncremental(projectId, {
          shots: [{ id: 'scene_03', visual: nightVisual }],
        });
        assert.equal(p.indexStatus, 'reconstructed');
        assert.equal(
          p.steps.find((s) => s.nodeId === 'image:scene_03')?.action,
          'rebuild',
        );
        const e = await engine.executeIncremental(
          projectId,
          { shots: [{ id: 'scene_03', visual: nightVisual }] },
          p.digest,
          { deps },
        );
        assert.equal(e.callCounts['image:scene_03'], 1);
        assert.equal(e.outputHashes['assets/generated/scene_03_still_earth.ppm'], cleanImg3);
        assert.equal(e.outputHashes[FINAL_MP4_REL], cleanFinal);
      };

      const tamperIndex = (projectDir: string, setBaseToHead: boolean) => {
        const indexPath = path.join(projectDir, DEPENDENCY_INDEX_JSON_REL);
        const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
          baseSnapshotId: string | null;
          nodes: Array<{ id: string; inputs: Record<string, unknown> }>;
        };
        if (setBaseToHead) {
          idx.baseSnapshotId = loadProjectMetadata(projectDir).headSnapshotId;
        }
        idx.nodes.find((n) => n.id === 'image:scene_03')!.inputs.visual = nightVisual;
        fs.writeFileSync(indexPath, `${JSON.stringify(idx, null, 2)}\n`, 'utf8');
      };

      // Case 1: Tamper inputs.visual only -> manual snapshot
      await runCase('s8-case1', async (engine, projectDir) => {
        tamperIndex(projectDir, false);
        await engine.createSnapshot('s8-case1', 'manual-1');
      });

      // Case 2: Tamper inputs.visual and set baseSnapshotId = HEAD -> manual snapshot
      await runCase('s8-case2', async (engine, projectDir) => {
        tamperIndex(projectDir, true);
        await engine.createSnapshot('s8-case2', 'manual-2');
      });

      // Case 3: Manual snapshot -> set baseSnapshotId = HEAD and tamper -> manual snapshot again
      await runCase('s8-case3', async (engine, projectDir) => {
        await engine.createSnapshot('s8-case3', 'manual-3a');
        tamperIndex(projectDir, true);
        await engine.createSnapshot('s8-case3', 'manual-3b');
      });

      // Normal manual snapshot with no changes -> 0 calls
      const { engine: normalEngine } = await setupFiveShotProject(homeDir, 's8-normal');
      await normalEngine.createSnapshot('s8-normal', 'manual-clean');
      const pNormal = await normalEngine.previewIncremental('s8-normal', {});
      assert.equal(pNormal.indexStatus, 'reconstructed');
      const eNormal = await normalEngine.executeIncremental('s8-normal', {}, pNormal.digest, {
        deps,
      });
      const normalCalls = Object.values(eNormal.callCounts).reduce((a, b) => a + b, 0);
      assert.equal(normalCalls, 0);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('s9.mjs regression: user-supplied auto:* labels via both API and CLI cannot bypass index trust or reconstruction (Cases A, B, C)', async () => {
    const homeDir = makeTempDir('vf-t10-s9-');
    try {
      const deps = createDeterministicMediaDeps();
      const nightVisual = '夜晚星空下的地球微光';

      const snapVia = async (
        via: 'api' | 'cli',
        engine: ReturnType<typeof createEngine>,
        projectId: string,
        label: string,
      ) => {
        if (via === 'api') {
          await engine.createSnapshot(projectId, label);
        } else {
          const res = await runCli(['snap', projectId, '-m', label], {
            homeDir,
            repoDir: REPO_DIR,
            stdout: { write: () => true } as unknown as NodeJS.WriteStream,
            stderr: { write: () => true } as unknown as NodeJS.WriteStream,
          });
          assert.equal(res.exitCode, 0);
        }
      };

      // Clean references
      const { initialExec: cleanOrig } = await setupFiveShotProject(homeDir, 's9-clean-orig');
      const origImg3 = cleanOrig.outputHashes['assets/generated/scene_03_still_earth.ppm'];

      const cleanNightEngine = createEngine({ homeDir, repoDir: REPO_DIR });
      await cleanNightEngine.initProject('s9-clean-night', 'animated-explainer');
      const cleanNightDir = path.join(homeDir, 'projects', 's9-clean-night');
      fs.writeFileSync(path.join(cleanNightDir, 'brief.txt'), '太阳系五镜头科普\n', 'utf8');
      const nightScript = parseSmokeScript(FIVE_SHOT_SCRIPT_JSON, { minScenes: 2, maxScenes: 5 });
      nightScript.scenes[2]!.visual = nightVisual;
      writeScriptArtifacts(cleanNightDir, nightScript, deriveScenePlan(nightScript));
      await cleanNightEngine.createSnapshot('s9-clean-night', 'base');
      const pCleanNight = await cleanNightEngine.previewIncremental('s9-clean-night', {});
      const eCleanNight = await cleanNightEngine.executeIncremental(
        's9-clean-night',
        {},
        pCleanNight.digest,
        { deps },
      );
      const cleanNightImg3 = eCleanNight.outputHashes['assets/generated/scene_03_still_earth.ppm'];
      const cleanNightFinal = eCleanNight.outputHashes[FINAL_MP4_REL];

      const cleanDurEngine = createEngine({ homeDir, repoDir: REPO_DIR });
      await cleanDurEngine.initProject('s9-clean-dur', 'animated-explainer');
      const cleanDurDir = path.join(homeDir, 'projects', 's9-clean-dur');
      fs.writeFileSync(path.join(cleanDurDir, 'brief.txt'), '太阳系五镜头科普\n', 'utf8');
      const durScript = parseSmokeScript(FIVE_SHOT_SCRIPT_JSON, { minScenes: 2, maxScenes: 5 });
      durScript.scenes[2]!.durationMs = 1200;
      writeScriptArtifacts(cleanDurDir, durScript, deriveScenePlan(durScript));
      await cleanDurEngine.createSnapshot('s9-clean-dur', 'base');
      const pCleanDur = await cleanDurEngine.previewIncremental('s9-clean-dur', {});
      const eCleanDur = await cleanDurEngine.executeIncremental(
        's9-clean-dur',
        {},
        pCleanDur.digest,
        { deps },
      );
      const cleanDurClip3 = eCleanDur.outputHashes[clipRelPath('scene_03')];
      const cleanDurFinal = eCleanDur.outputHashes[FINAL_MP4_REL];

      for (const via of ['api', 'cli'] as const) {
        // Case A: Tamper inputs.visual + baseSnapshotId=HEAD, snap with label 'auto:incremental'
        const idA = `s9-a-${via}`;
        const { engine: engA, projectDir: dirA } = await setupFiveShotProject(homeDir, idA);
        const indexPathA = path.join(dirA, DEPENDENCY_INDEX_JSON_REL);
        const idxA = JSON.parse(fs.readFileSync(indexPathA, 'utf8')) as {
          baseSnapshotId: string | null;
          nodes: Array<{ id: string; inputs: Record<string, unknown> }>;
        };
        idxA.baseSnapshotId = loadProjectMetadata(dirA).headSnapshotId;
        idxA.nodes.find((n) => n.id === 'image:scene_03')!.inputs.visual = nightVisual;
        fs.writeFileSync(indexPathA, `${JSON.stringify(idxA, null, 2)}\n`, 'utf8');
        await snapVia(via, engA, idA, 'auto:incremental');

        const pA = await engA.previewIncremental(idA, {
          shots: [{ id: 'scene_03', visual: nightVisual }],
        });
        assert.equal(pA.indexStatus, 'reconstructed');
        assert.equal(pA.steps.find((s) => s.nodeId === 'image:scene_03')?.action, 'rebuild');
        const eA = await engA.executeIncremental(
          idA,
          { shots: [{ id: 'scene_03', visual: nightVisual }] },
          pA.digest,
          { deps },
        );
        assert.equal(eA.callCounts['image:scene_03'], 1);
        assert.equal(eA.outputHashes['assets/generated/scene_03_still_earth.ppm'], cleanNightImg3);
        assert.equal(eA.outputHashes[FINAL_MP4_REL], cleanNightFinal);

        // Case B: Overwrite image 3 with image 1 bytes, snap with auto:assets / auto:incremental, corrupt index, no-op
        const idB = `s9-b-${via}`;
        const { engine: engB, projectDir: dirB } = await setupFiveShotProject(homeDir, idB);
        fs.copyFileSync(
          path.join(dirB, 'assets/generated/scene_01_still_sky.ppm'),
          path.join(dirB, 'assets/generated/scene_03_still_earth.ppm'),
        );
        await snapVia(via, engB, idB, via === 'api' ? 'auto:incremental' : 'auto:assets');
        fs.writeFileSync(path.join(dirB, DEPENDENCY_INDEX_JSON_REL), '{corrupt', 'utf8');

        const pB = await engB.previewIncremental(idB, {});
        assert.equal(pB.steps.find((s) => s.nodeId === 'image:scene_03')?.action, 'rebuild');
        const eB = await engB.executeIncremental(idB, {}, pB.digest, { deps });
        assert.equal(eB.callCounts['image:scene_03'], 1);
        assert.equal(eB.outputHashes['assets/generated/scene_03_still_earth.ppm'], origImg3);

        // Case C: Case B setup, then edit scene_03 durationMs -> clip 3 must use restored original image 3
        const idC = `s9-c-${via}`;
        const { engine: engC, projectDir: dirC } = await setupFiveShotProject(homeDir, idC);
        fs.copyFileSync(
          path.join(dirC, 'assets/generated/scene_01_still_sky.ppm'),
          path.join(dirC, 'assets/generated/scene_03_still_earth.ppm'),
        );
        await snapVia(via, engC, idC, 'auto:assets');
        fs.writeFileSync(path.join(dirC, DEPENDENCY_INDEX_JSON_REL), '{corrupt', 'utf8');

        const pC = await engC.previewIncremental(idC, {
          shots: [{ id: 'scene_03', durationMs: 1200 }],
        });
        assert.equal(pC.steps.find((s) => s.nodeId === 'image:scene_03')?.action, 'rebuild');
        const eC = await engC.executeIncremental(
          idC,
          { shots: [{ id: 'scene_03', durationMs: 1200 }] },
          pC.digest,
          { deps },
        );
        assert.equal(eC.callCounts['image:scene_03'], 1);
        assert.equal(eC.outputHashes[clipRelPath('scene_03')], cleanDurClip3);
        assert.equal(eC.outputHashes[FINAL_MP4_REL], cleanDurFinal);
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
