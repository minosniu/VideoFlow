import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { FilesystemCasStore } from '../src/cas.js';
import {
  DirtyWorkspaceError,
  InvalidPathError,
  MissingCasObjectError,
} from '../src/errors.js';
import {
  applyCheckout,
  classifyWorkspacePath,
  createSnapshot,
  diffAssets,
  hashWorkspace,
  loadProjectMetadata,
  planCheckout,
  snapshotFilePath,
  syncWorkspace,
  writeProjectMetadata,
} from '../src/snapshot.js';
import type { CasDigest, ProjectMetadata, Snapshot } from '../src/types.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(projectDir: string, rel: string, contents: string | Buffer): string {
  const abs = path.join(projectDir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
  return abs;
}

function readRel(projectDir: string, rel: string): string {
  return fs.readFileSync(path.join(projectDir, ...rel.split('/')), 'utf8');
}

function existsRel(projectDir: string, rel: string): boolean {
  return fs.existsSync(path.join(projectDir, ...rel.split('/')));
}

function modeOf(filePath: string): number {
  return fs.statSync(filePath).mode & 0o777;
}

function initProject(home: string, projectId = 'demo'): {
  home: string;
  projectDir: string;
  cas: FilesystemCasStore;
} {
  const projectDir = path.join(home, 'projects', projectId);
  fs.mkdirSync(path.join(projectDir, '.vf', 'snapshots'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'renders'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'metadata'), { recursive: true });
  const meta: ProjectMetadata = {
    id: projectId,
    workflowId: 'animated-explainer',
    workflowCommit: 'a'.repeat(40),
    headSnapshotId: null,
    currentStage: 'assets',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  writeProjectMetadata(projectDir, meta);
  return { home, projectDir, cas: new FilesystemCasStore(home) };
}

describe('classifyWorkspacePath', () => {
  it('sends assets and renders to the assets map and ignores .vf', () => {
    assert.equal(classifyWorkspacePath('assets/audio/a.wav'), 'assets');
    assert.equal(classifyWorkspacePath('renders/draft.mp4'), 'assets');
    assert.equal(classifyWorkspacePath('brief.txt'), 'stateFiles');
    assert.equal(classifyWorkspacePath('metadata/script.json'), 'stateFiles');
    assert.equal(classifyWorkspacePath('pipeline/state.json'), 'stateFiles');
    assert.equal(classifyWorkspacePath('.vf/project.json'), 'ignore');
    assert.equal(classifyWorkspacePath('.vf/snapshots/x.json'), 'ignore');
    assert.equal(classifyWorkspacePath('.git/HEAD'), 'ignore');
    assert.equal(classifyWorkspacePath('node_modules/pkg/index.js'), 'ignore');
  });
});

describe('diffAssets', () => {
  it('emits only_current, only_target, modified, and unchanged', () => {
    const a = `sha256:${'a'.repeat(64)}` as CasDigest;
    const b = `sha256:${'b'.repeat(64)}` as CasDigest;
    const c = `sha256:${'c'.repeat(64)}` as CasDigest;
    const diffs = diffAssets(
      { 'assets/keep.wav': a, 'assets/changed.png': a, 'assets/extra.bin': c },
      { 'assets/keep.wav': a, 'assets/changed.png': b, 'assets/old.bin': a },
    );
    assert.deepEqual(
      diffs.map((d) => [d.path, d.status]),
      [
        ['assets/changed.png', 'modified'],
        ['assets/extra.bin', 'only_current'],
        ['assets/keep.wav', 'unchanged'],
        ['assets/old.bin', 'only_target'],
      ],
    );
  });
});

describe('snapshot create, checkout, and GC protection', { concurrency: false }, () => {
  let home: string;
  let projectDir: string;
  let cas: FilesystemCasStore;
  let s1: Snapshot;
  let s2: Snapshot;
  let s1Bytes: Buffer;

  before(async () => {
    home = makeTempDir('vf-snap-');
    ({ projectDir, cas } = initProject(home));
    writeRel(projectDir, 'brief.txt', 'hello-brief');
    writeRel(projectDir, 'metadata/script.json', '{"ok":true}');
    writeRel(projectDir, 'assets/voice.wav', 'voice-v1');
    writeRel(projectDir, '.vf/marker.txt', 'do-not-delete');

    s1 = await createSnapshot(projectDir, cas, 'v1');
    s1Bytes = fs.readFileSync(snapshotFilePath(projectDir, s1.id));
    assert.equal(modeOf(snapshotFilePath(projectDir, s1.id)), 0o444);

    writeRel(projectDir, 'assets/voice.wav', 'voice-v2');
    writeRel(projectDir, 'assets/extra/only-s2.bin', 'only-s2');
    writeRel(projectDir, 'renders/draft.mp4', 'draft-mp4');
    s2 = await createSnapshot(projectDir, cas, 'v2');
    assert.equal(s2.parent, s1.id);
    assert.equal(loadProjectMetadata(projectDir).headSnapshotId, s2.id);
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('rolls back exactly to S1, pruning orphans and restoring binaries', async () => {
    const result = await applyCheckout(projectDir, cas, s1.id, s1.assets);
    assert.equal(result.derived, false);
    assert.equal(result.headSnapshotId, s1.id);
    assert.equal(loadProjectMetadata(projectDir).headSnapshotId, s1.id);
    assert.equal(readRel(projectDir, 'assets/voice.wav'), 'voice-v1');
    assert.equal(readRel(projectDir, 'brief.txt'), 'hello-brief');
    assert.equal(existsRel(projectDir, 'assets/extra/only-s2.bin'), false);
    assert.equal(existsRel(projectDir, 'assets/extra'), false);
    assert.equal(existsRel(projectDir, 'renders/draft.mp4'), false);
    assert.equal(readRel(projectDir, '.vf/marker.txt'), 'do-not-delete');
    assert.deepEqual(
      fs.readFileSync(snapshotFilePath(projectDir, s1.id)),
      s1Bytes,
    );
    assert.equal(modeOf(snapshotFilePath(projectDir, s1.id)), 0o444);
  });

  it('derives S_new when keeping selected current assets', async () => {
    await applyCheckout(projectDir, cas, s2.id, s2.assets, { force: true });
    assert.equal(readRel(projectDir, 'assets/voice.wav'), 'voice-v2');

    const voiceV2 = s2.assets['assets/voice.wav'];
    const draft = s2.assets['renders/draft.mp4'];
    assert.ok(voiceV2);
    assert.ok(draft);

    const targetAssets = {
      ...s1.assets,
      'assets/voice.wav': voiceV2,
      'renders/draft.mp4': draft,
    };
    const result = await applyCheckout(projectDir, cas, s1.id, targetAssets);
    assert.equal(result.derived, true);
    assert.equal(result.snapshot.parent, s1.id);
    assert.equal(result.headSnapshotId, result.snapshot.id);
    assert.equal(loadProjectMetadata(projectDir).headSnapshotId, result.snapshot.id);
    assert.equal(readRel(projectDir, 'assets/voice.wav'), 'voice-v2');
    assert.equal(readRel(projectDir, 'renders/draft.mp4'), 'draft-mp4');
    assert.equal(existsRel(projectDir, 'assets/extra/only-s2.bin'), false);
    assert.equal(existsRel(projectDir, 'assets/extra'), false);
    assert.deepEqual(
      fs.readFileSync(snapshotFilePath(projectDir, s1.id)),
      s1Bytes,
    );

    const dry = cas.gc({ dryRun: true });
    const s1Voice = s1.assets['assets/voice.wav'];
    const dropped = s2.assets['assets/extra/only-s2.bin'];
    assert.ok(s1Voice);
    assert.ok(dropped);
    assert.ok(cas.exists(s1Voice));
    assert.ok(cas.exists(voiceV2));
    assert.ok(cas.exists(draft));
    assert.ok(cas.exists(dropped));
    assert.equal(dry.orphans.includes(dropped), false);

    const orphanSrc = path.join(home, 'never-snapped.txt');
    fs.writeFileSync(orphanSrc, 'no-snapshot-ref');
    const orphan = await cas.put(orphanSrc);
    const afterPut = cas.gc({ dryRun: true });
    assert.ok(afterPut.orphans.includes(orphan));
    const applied = cas.gc({ dryRun: false });
    assert.ok(applied.deleted.includes(orphan));
    assert.equal(cas.exists(orphan), false);
    assert.ok(cas.exists(s1Voice));
    assert.ok(cas.exists(voiceV2));
    assert.ok(cas.exists(dropped));
  });
});

describe('dirty guard, missing CAS abort, and .vf protection', () => {
  it('refuses checkout on a dirty workspace without --force', async () => {
    const home = makeTempDir('vf-dirty-');
    const { projectDir, cas } = initProject(home);
    writeRel(projectDir, 'brief.txt', 'v1');
    writeRel(projectDir, 'assets/a.bin', 'a1');
    const s1 = await createSnapshot(projectDir, cas, 'v1');
    writeRel(projectDir, 'brief.txt', 'dirty');
    await assert.rejects(
      () => applyCheckout(projectDir, cas, s1.id, s1.assets),
      DirtyWorkspaceError,
    );
    assert.equal(readRel(projectDir, 'brief.txt'), 'dirty');
    assert.equal(loadProjectMetadata(projectDir).headSnapshotId, s1.id);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('puts kept untracked files under --force before syncing', async () => {
    const home = makeTempDir('vf-force-keep-');
    const { projectDir, cas } = initProject(home);
    writeRel(projectDir, 'brief.txt', 'v1');
    writeRel(projectDir, 'assets/a.bin', 'a1');
    const s1 = await createSnapshot(projectDir, cas, 'v1');
    writeRel(projectDir, 'assets/kept.bin', 'keep-me');
    const maps = await hashWorkspace(projectDir);
    const kept = maps.assets['assets/kept.bin'];
    assert.ok(kept);
    assert.equal(cas.exists(kept), false);
    const targetAssets = { ...s1.assets, 'assets/kept.bin': kept };
    const result = await applyCheckout(projectDir, cas, s1.id, targetAssets, {
      force: true,
      label: 'keep untracked',
    });
    assert.equal(result.derived, true);
    assert.equal(readRel(projectDir, 'assets/kept.bin'), 'keep-me');
    assert.ok(cas.exists(kept));
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('aborts syncWorkspace when a CAS object is missing and leaves the disk unchanged', async () => {
    const home = makeTempDir('vf-missing-');
    const { projectDir, cas } = initProject(home);
    writeRel(projectDir, 'brief.txt', 'stay');
    writeRel(projectDir, 'assets/a.bin', 'alpha');
    writeRel(projectDir, '.vf/marker.txt', 'keep');
    const s1 = await createSnapshot(projectDir, cas, 'v1');
    const briefDigest = s1.stateFiles['brief.txt'];
    assert.ok(briefDigest);
    fs.unlinkSync(cas.objectPath(briefDigest));

    const beforeFiles = await hashWorkspace(projectDir);
    const markerBefore = readRel(projectDir, '.vf/marker.txt');
    await assert.rejects(
      () => syncWorkspace(projectDir, cas, s1.stateFiles, s1.assets),
      MissingCasObjectError,
    );
    assert.deepEqual(await hashWorkspace(projectDir), beforeFiles);
    assert.equal(readRel(projectDir, 'brief.txt'), 'stay');
    assert.equal(readRel(projectDir, 'assets/a.bin'), 'alpha');
    assert.equal(readRel(projectDir, '.vf/marker.txt'), markerBefore);
    assert.ok(fs.existsSync(path.join(projectDir, '.vf', 'snapshots')));
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('syncWorkspace path validation', () => {
  it('rejects ignored and mismatched paths before any disk change', async () => {
    const home = makeTempDir('vf-path-guard-');
    const { projectDir, cas } = initProject(home);
    writeRel(projectDir, 'brief.txt', 'hi');
    writeRel(projectDir, 'assets/keep.bin', 'keep');
    const s1 = await createSnapshot(projectDir, cas, 'v1');
    const briefDigest = s1.stateFiles['brief.txt'];
    assert.ok(briefDigest);
    const projectJsonBefore = fs.readFileSync(
      path.join(projectDir, '.vf', 'project.json'),
      'utf8',
    );
    const keepBefore = readRel(projectDir, 'assets/keep.bin');

    await assert.rejects(
      () =>
        syncWorkspace(projectDir, cas, s1.stateFiles, {
          '.vf/project.json': briefDigest,
        }),
      InvalidPathError,
    );
    assert.equal(
      fs.readFileSync(path.join(projectDir, '.vf', 'project.json'), 'utf8'),
      projectJsonBefore,
    );
    assert.equal(readRel(projectDir, 'assets/keep.bin'), keepBefore);

    await assert.rejects(
      () =>
        syncWorkspace(projectDir, cas, s1.stateFiles, {
          '../escape.txt': briefDigest,
        }),
      InvalidPathError,
    );
    assert.equal(readRel(projectDir, 'assets/keep.bin'), keepBefore);
    assert.equal(existsRel(projectDir, 'brief.txt'), true);

    await assert.rejects(
      () =>
        syncWorkspace(projectDir, cas, s1.stateFiles, {
          'brief.txt': briefDigest,
        }),
      InvalidPathError,
    );
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('normalizes ./ prefixes so keep-set matching still works', async () => {
    const home = makeTempDir('vf-norm-');
    const { projectDir, cas } = initProject(home);
    writeRel(projectDir, 'brief.txt', 'hi');
    writeRel(projectDir, 'assets/voice.wav', 'v1');
    const s1 = await createSnapshot(projectDir, cas, 'v1');
    const voice = s1.assets['assets/voice.wav'];
    assert.ok(voice);
    await syncWorkspace(projectDir, cas, s1.stateFiles, {
      './assets/voice.wav': voice,
    });
    assert.equal(readRel(projectDir, 'assets/voice.wav'), 'v1');
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('applyCheckout force ingest safety', () => {
  it('throws MissingCasObjectError when a historical object and workspace file are both missing', async () => {
    const home = makeTempDir('vf-force-enoent-');
    const { projectDir, cas } = initProject(home);
    writeRel(projectDir, 'brief.txt', 'v1');
    writeRel(projectDir, 'assets/v1.bin', 'historical');
    const s1 = await createSnapshot(projectDir, cas, 'v1');
    const digest = s1.assets['assets/v1.bin'];
    assert.ok(digest);
    fs.unlinkSync(cas.objectPath(digest));
    fs.unlinkSync(path.join(projectDir, 'assets', 'v1.bin'));
    await assert.rejects(
      () => applyCheckout(projectDir, cas, s1.id, s1.assets, { force: true }),
      MissingCasObjectError,
    );
    assert.equal(cas.exists(digest), false);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('does not put mismatched dirty bytes into CAS when a historical object is missing', async () => {
    const home = makeTempDir('vf-force-mismatch-');
    const { projectDir, cas } = initProject(home);
    writeRel(projectDir, 'brief.txt', 'v1');
    writeRel(projectDir, 'assets/v1.bin', 'historical');
    const s1 = await createSnapshot(projectDir, cas, 'v1');
    const digest = s1.assets['assets/v1.bin'];
    assert.ok(digest);
    fs.unlinkSync(cas.objectPath(digest));
    writeRel(projectDir, 'assets/v1.bin', 'dirty-v2');
    const dirtyDigest = (await hashWorkspace(projectDir)).assets['assets/v1.bin'];
    assert.ok(dirtyDigest);
    assert.notEqual(dirtyDigest, digest);

    await assert.rejects(
      () => applyCheckout(projectDir, cas, s1.id, s1.assets, { force: true }),
      MissingCasObjectError,
    );
    assert.equal(cas.exists(digest), false);
    assert.equal(cas.exists(dirtyDigest), false);
    assert.equal(readRel(projectDir, 'assets/v1.bin'), 'dirty-v2');
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('workspace symlink containment', () => {
  it('rejects a symlink into .vf and leaves snapshot files intact', async () => {
    const home = makeTempDir('vf-link-vf-');
    const { projectDir, cas } = initProject(home);
    writeRel(projectDir, 'brief.txt', 'v1');
    writeRel(projectDir, 'assets/a.bin', 'a1');
    const s1 = await createSnapshot(projectDir, cas, 'v1');
    const snapPath = snapshotFilePath(projectDir, s1.id);
    const snapBefore = fs.readFileSync(snapPath);
    const projectBefore = fs.readFileSync(
      path.join(projectDir, '.vf', 'project.json'),
    );
    fs.symlinkSync('../.vf', path.join(projectDir, 'assets', 'vflink'));

    await assert.rejects(
      () => syncWorkspace(projectDir, cas, s1.stateFiles, s1.assets),
      InvalidPathError,
    );
    assert.deepEqual(fs.readFileSync(snapPath), snapBefore);
    assert.deepEqual(
      fs.readFileSync(path.join(projectDir, '.vf', 'project.json')),
      projectBefore,
    );
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('rejects a dangling in-workspace symlink without crashing', async () => {
    const home = makeTempDir('vf-dangling-');
    const { projectDir, cas } = initProject(home);
    writeRel(projectDir, 'brief.txt', 'v1');
    writeRel(projectDir, 'assets/a.bin', 'a1');
    const s1 = await createSnapshot(projectDir, cas, 'v1');
    fs.symlinkSync('./missing.bin', path.join(projectDir, 'assets', 'dangling.bin'));
    await assert.rejects(
      () => hashWorkspace(projectDir),
      InvalidPathError,
    );
    await assert.rejects(
      () => syncWorkspace(projectDir, cas, s1.stateFiles, s1.assets),
      InvalidPathError,
    );
    assert.equal(readRel(projectDir, 'assets/a.bin'), 'a1');
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('unlinks a directory symlink instead of deleting files through it', async () => {
    const home = makeTempDir('vf-dirlink-');
    const { projectDir, cas } = initProject(home);
    writeRel(projectDir, 'brief.txt', 'v1');
    writeRel(projectDir, 'assets/keep/keep.bin', 'keep-bytes');
    const s1 = await createSnapshot(projectDir, cas, 'v1');
    fs.symlinkSync('keep', path.join(projectDir, 'assets', 'alias'));
    await syncWorkspace(projectDir, cas, s1.stateFiles, s1.assets);
    assert.equal(readRel(projectDir, 'assets/keep/keep.bin'), 'keep-bytes');
    assert.equal(
      fs.existsSync(path.join(projectDir, 'assets', 'alias')),
      false,
    );
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('applyCheckout completed status reset', () => {
  it('sets status back to active and omits completedAt', async () => {
    const home = makeTempDir('vf-completed-');
    const { projectDir, cas } = initProject(home);
    writeRel(projectDir, 'brief.txt', 'v1');
    writeRel(projectDir, 'assets/a.bin', 'a1');
    const s1 = await createSnapshot(projectDir, cas, 'v1');
    writeProjectMetadata(projectDir, {
      ...loadProjectMetadata(projectDir),
      status: 'completed',
      completedAt: '2026-01-02T00:00:00Z',
    });
    await applyCheckout(projectDir, cas, s1.id, s1.assets, { force: true });
    const meta = loadProjectMetadata(projectDir);
    assert.equal(meta.status, 'active');
    assert.equal(meta.completedAt, undefined);
    assert.equal(meta.headSnapshotId, s1.id);
    const plan = await planCheckout(projectDir, s1.id);
    assert.equal(plan.dirty, false);
    fs.rmSync(home, { recursive: true, force: true });
  });
});
