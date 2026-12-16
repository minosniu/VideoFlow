import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { InvalidIdError, WorkflowParseError } from '../src/errors.js';
import {
  checkStageOutputs,
  listWorkflows,
  loadWorkflowAtCommit,
  parseWorkflow,
  resolveWorkflowCommit,
} from '../src/workflow.js';
import type { WorkflowStage } from '../src/types.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function findRepoDir(startDir: string): string {
  let current = startDir;
  while (true) {
    const pkg = path.join(current, 'package.json');
    const workflows = path.join(current, 'workflows');
    if (fs.existsSync(pkg) && fs.existsSync(workflows)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error('Cannot find VideoFlow repository root from test file');
    }
    current = parent;
  }
}

const REPO_DIR = findRepoDir(TEST_DIR);
const FIXTURES = path.join(REPO_DIR, 'test', 'fixtures');
const CLT_GIT_BIN = '/Library/Developer/CommandLineTools/usr/bin';
const CLT_GIT_EXEC = '/Library/Developer/CommandLineTools/usr/libexec/git-core';

function ensureGitOnPath(): void {
  if (fs.existsSync(path.join(CLT_GIT_BIN, 'git'))) {
    const parts = (process.env.PATH ?? '').split(path.delimiter);
    if (parts[0] !== CLT_GIT_BIN) {
      process.env.PATH = `${CLT_GIT_BIN}${path.delimiter}${process.env.PATH ?? ''}`;
    }
    if (!process.env.GIT_EXEC_PATH && fs.existsSync(CLT_GIT_EXEC)) {
      process.env.GIT_EXEC_PATH = CLT_GIT_EXEC;
    }
  }
}

ensureGitOnPath();

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8');
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: process.env,
  }).trim();
}

function writeRel(root: string, rel: string, contents: string): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
}

function expectParseError(raw: string, id: string, pattern: RegExp): WorkflowParseError {
  let caught: unknown;
  try {
    parseWorkflow(id, raw);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof WorkflowParseError, `expected WorkflowParseError, got ${String(caught)}`);
  assert.match(caught.message, /^line \d+: /);
  assert.match(caught.message, pattern);
  assert.ok(caught.line >= 1);
  return caught;
}

describe('parseWorkflow', () => {
  it('parses workflows/animated-explainer.wf.md with 4 stages and snapshot defaults', () => {
    const raw = fs.readFileSync(
      path.join(REPO_DIR, 'workflows', 'animated-explainer.wf.md'),
      'utf8',
    );
    const spec = parseWorkflow('animated-explainer', raw);
    assert.equal(spec.id, 'animated-explainer');
    assert.equal(spec.name, 'Animated Explainer');
    assert.equal(spec.defaults.snapshot, true);
    assert.equal(spec.defaults.budget_hint_usd, 2);
    assert.match(spec.overview, /OpenMontage/);
    assert.deepEqual(
      spec.stages.map((stage) => stage.id),
      ['research', 'script', 'assets', 'render'],
    );

    const research = spec.stages[0];
    assert.ok(research);
    assert.deepEqual(research.contract.outputs, [
      'metadata/research.json',
      'metadata/proposal.json',
    ]);
    assert.equal(research.contract.gate, 'auto');
    assert.equal(research.contract.snapshot, false);
    assert.deepEqual(research.contract.tools, []);
    assert.match(research.instructions, /brief\.txt/);
    assert.match(research.constraints, /3 个可信来源/);

    const script = spec.stages[1];
    assert.ok(script);
    assert.equal(script.contract.gate, 'human');
    assert.equal(script.contract.snapshot, true);

    const assets = spec.stages[2];
    assert.ok(assets);
    assert.deepEqual(assets.contract.tools, ['tts', 'image_gen', 'stock_search']);
    assert.ok(assets.contract.outputs.includes('assets/audio/*'));

    const render = spec.stages[3];
    assert.ok(render);
    assert.deepEqual(render.contract.outputs, ['renders/final.mp4']);
    assert.deepEqual(render.contract.tools, ['compose', 'ffmpeg']);
    assert.equal(render.contract.snapshot, true);
  });

  it('inherits defaults.snapshot when the contract omits snapshot', () => {
    const spec = parseWorkflow('valid-inherit', readFixture('valid-inherit.wf.md'));
    assert.equal(spec.stages.length, 1);
    assert.equal(spec.stages[0]?.contract.snapshot, true);
    assert.equal(spec.stages[0]?.contract.gate, 'auto');
    assert.equal(spec.defaults.budget_hint_usd, 1.5);
  });

  it('rejects missing frontmatter', () => {
    expectParseError(
      readFixture('missing-frontmatter.wf.md'),
      'missing-frontmatter',
      /frontmatter/i,
    );
  });

  it('rejects an unauthorized H2 heading', () => {
    expectParseError(readFixture('illegal-h2.wf.md'), 'illegal-h2', /Unauthorized H2/);
  });

  it('rejects a workflow with 0 stages', () => {
    expectParseError(readFixture('zero-stages.wf.md'), 'zero-stages', /at least one/);
  });

  it('rejects a duplicate stage id', () => {
    expectParseError(readFixture('duplicate-stage.wf.md'), 'duplicate-stage', /Duplicate stage id/);
  });

  it('rejects a stage with 0 yaml contract blocks', () => {
    expectParseError(readFixture('zero-contract.wf.md'), 'zero-contract', /exactly one yaml contract/);
  });

  it('rejects a stage with 2 yaml contract blocks', () => {
    expectParseError(readFixture('two-contracts.wf.md'), 'two-contracts', /exactly one yaml contract/);
  });

  it('rejects an invalid gate', () => {
    expectParseError(readFixture('invalid-gate.wf.md'), 'invalid-gate', /gate/);
  });

  it('rejects empty outputs', () => {
    expectParseError(readFixture('empty-outputs.wf.md'), 'empty-outputs', /outputs/);
  });

  it('rejects outputs that traverse with ..', () => {
    expectParseError(readFixture('path-traversal.wf.md'), 'path-traversal', /\.\./);
  });

  it('rejects an unauthorized H3 heading', () => {
    expectParseError(readFixture('illegal-h3.wf.md'), 'illegal-h3', /Unauthorized H3/);
  });

  it('reports yaml contract syntax errors on the file line of the bad token', () => {
    const err = expectParseError(
      readFixture('invalid-contract-yaml.wf.md'),
      'invalid-contract-yaml',
      /Invalid yaml contract/,
    );
    assert.equal(err.line, 11);
  });
});

describe('listWorkflows', () => {
  it('lists the repository animated-explainer workflow', () => {
    const listed = listWorkflows(REPO_DIR);
    const ids = listed.map((item) => item.id);
    assert.ok(ids.includes('animated-explainer'));
    const explainer = listed.find((item) => item.id === 'animated-explainer');
    assert.equal(explainer?.stages.length, 4);
  });
});

describe('Git commit locking', () => {
  let repo: string;

  before(() => {
    repo = makeTempDir('vf-wf-git-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'VideoFlow Test']);
    git(repo, ['config', 'user.email', 'vf@test.local']);
    fs.mkdirSync(path.join(repo, 'workflows'));
    writeRel(
      repo,
      'workflows/locked.wf.md',
      `---
name: "Locked V1"
description: "First locked version"
---

## Stage: only

\`\`\`yaml contract
outputs:
  - "v1.txt"
gate: auto
snapshot: false
\`\`\`
`,
    );
    git(repo, ['add', 'workflows/locked.wf.md']);
    git(repo, ['commit', '-m', 'v1']);
  });

  after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('loads the v1 spec after v2 is committed', () => {
    const v1Sha = resolveWorkflowCommit(repo, 'locked');
    assert.match(v1Sha, /^[0-9a-f]{40}$/);
    const v1 = loadWorkflowAtCommit(repo, 'locked', v1Sha);
    assert.equal(v1.name, 'Locked V1');
    assert.deepEqual(v1.stages[0]?.contract.outputs, ['v1.txt']);
    assert.equal(v1.stages[0]?.contract.snapshot, false);

    writeRel(
      repo,
      'workflows/locked.wf.md',
      `---
name: "Locked V2"
description: "Second locked version"
defaults:
  snapshot: true
---

## Stage: only

\`\`\`yaml contract
outputs:
  - "v2.txt"
gate: human
\`\`\`
`,
    );
    git(repo, ['add', 'workflows/locked.wf.md']);
    git(repo, ['commit', '-m', 'v2']);

    const v2Sha = resolveWorkflowCommit(repo, 'locked');
    assert.notEqual(v2Sha, v1Sha);
    const v2 = loadWorkflowAtCommit(repo, 'locked', v2Sha);
    assert.equal(v2.name, 'Locked V2');
    assert.deepEqual(v2.stages[0]?.contract.outputs, ['v2.txt']);
    assert.equal(v2.stages[0]?.contract.gate, 'human');
    assert.equal(v2.stages[0]?.contract.snapshot, true);

    const lockedV1 = loadWorkflowAtCommit(repo, 'locked', v1Sha);
    assert.equal(lockedV1.name, 'Locked V1');
    assert.deepEqual(lockedV1.stages[0]?.contract.outputs, ['v1.txt']);
    assert.equal(lockedV1.stages[0]?.contract.gate, 'auto');
    assert.equal(lockedV1.stages[0]?.contract.snapshot, false);
  });

  it('rejects option-like commitSha before spawning git', () => {
    const probe = path.join(os.tmpdir(), `vf-git-probe-${process.pid}`);
    fs.rmSync(probe, { force: true });
    assert.throws(
      () => loadWorkflowAtCommit(repo, 'locked', `--output=${probe}`),
      InvalidIdError,
    );
    assert.throws(
      () => loadWorkflowAtCommit('/nonexistent-videoflow-repo', 'locked', '--output=/tmp/probe'),
      InvalidIdError,
    );
    assert.throws(
      () => loadWorkflowAtCommit(repo, 'locked', 'abc'),
      InvalidIdError,
    );
    assert.equal(fs.existsSync(probe), false);
  });
});

describe('checkStageOutputs', () => {
  let projectDir: string;

  before(() => {
    projectDir = makeTempDir('vf-wf-out-');
  });

  after(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  function stage(outputs: string[]): WorkflowStage {
    return {
      id: 'assets',
      contract: { outputs, gate: 'human', snapshot: true, tools: [] },
      instructions: '',
      constraints: '',
    };
  }

  it('passes exact paths and globs when files exist', () => {
    writeRel(projectDir, 'metadata/asset_manifest.json', '{}');
    writeRel(projectDir, 'assets/audio/scene_01.wav', 'wav');
    writeRel(projectDir, 'assets/audio/scene_02.wav', 'wav');
    const result = checkStageOutputs(
      projectDir,
      stage(['metadata/asset_manifest.json', 'assets/audio/*']),
    );
    assert.equal(result.satisfied, true);
    assert.equal(result.checks.length, 2);
    assert.deepEqual(result.checks[0]?.matched, ['metadata/asset_manifest.json']);
    assert.equal(result.checks[0]?.missing, false);
    assert.deepEqual(result.checks[1]?.matched, [
      'assets/audio/scene_01.wav',
      'assets/audio/scene_02.wav',
    ]);
    assert.equal(result.checks[1]?.missing, false);
  });

  it('reports the exact missing patterns', () => {
    const result = checkStageOutputs(
      projectDir,
      stage([
        'metadata/asset_manifest.json',
        'assets/generated/*',
        'renders/final.mp4',
      ]),
    );
    assert.equal(result.satisfied, false);
    const missing = result.checks.filter((check) => check.missing).map((check) => check.pattern);
    assert.deepEqual(missing, ['assets/generated/*', 'renders/final.mp4']);
    const present = result.checks.find((check) => check.pattern === 'metadata/asset_manifest.json');
    assert.equal(present?.missing, false);
  });
});
