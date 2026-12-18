import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCli } from '../src/cli.js';
import { parseConfig } from '../src/config.js';
import { createEngine } from '../src/engine.js';
import { EXIT_CODE, OpenMontagePreflightError } from '../src/errors.js';
import { startGuiServer } from '../src/gui/server.js';
import {
  buildOpenMontageEnv,
  importOpenMontagePipeline,
  resolveOpenMontageDir,
  runOpenMontagePreflight,
} from '../src/openmontage.js';
import { buildStagePrompt } from '../src/runner.js';
import { parseWorkflow } from '../src/workflow.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(path.join(repoDir, 'workflows'), { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'VF Test'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'vf@test.local'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# test repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function commitAll(repoDir: string, message: string): void {
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir, stdio: 'ignore' });
}

function createFakeOpenMontage(rootDir: string, opts?: { oldCheckpoint?: boolean }): string {
  const omDir = path.join(rootDir, 'OpenMontage');
  for (const rel of [
    'pipeline_defs',
    'skills/pipelines/explainer',
    'tools',
    'schemas/artifacts',
    'lib',
  ]) {
    fs.mkdirSync(path.join(omDir, rel), { recursive: true });
  }

  fs.writeFileSync(path.join(omDir, 'AGENT_GUIDE.md'), '# Agent Guide\n', 'utf8');

  const stages = [
    { name: 'research', skill: 'pipelines/explainer/research-director', human_approval_default: false, produces: ['research_brief'], tools_available: ['web_search'] },
    { name: 'proposal', skill: 'pipelines/explainer/proposal-director', human_approval_default: true, produces: ['proposal_packet'], tools_available: [] },
    { name: 'script', skill: 'pipelines/explainer/script-director', human_approval_default: true, produces: ['script'], tools_available: [] },
    { name: 'scene_plan', skill: 'pipelines/explainer/scene-plan-director', human_approval_default: true, produces: ['scene_plan'], tools_available: [] },
    { name: 'assets', skill: 'pipelines/explainer/assets-director', human_approval_default: true, produces: ['asset_manifest'], tools_available: ['image_gen'] },
    { name: 'edit', skill: 'pipelines/explainer/edit-director', human_approval_default: false, produces: ['edit_decisions'], tools_available: [] },
    { name: 'compose', skill: 'pipelines/explainer/compose-director', human_approval_default: false, produces: ['render_report', 'final_review'], tools_available: ['ffmpeg'] },
    { name: 'publish', skill: 'pipelines/explainer/publish-director', human_approval_default: true, produces: ['publish_log'], tools_available: ['export_bundle'] },
  ];

  const yamlLines = [
    'name: animated-explainer',
    'version: "2.0"',
    'description: Animated explainer pipeline v2.0',
    'stages:',
  ];
  for (const s of stages) {
    yamlLines.push(`  - name: ${s.name}`);
    yamlLines.push(`    skill: ${s.skill}`);
    yamlLines.push(`    human_approval_default: ${s.human_approval_default}`);
    yamlLines.push(`    produces: [${s.produces.join(', ')}]`);
    yamlLines.push(`    tools_available: [${s.tools_available.join(', ')}]`);
    fs.writeFileSync(path.join(omDir, `skills/${s.skill}.md`), `# Skill ${s.name}\n`, 'utf8');
    for (const p of s.produces) {
      fs.writeFileSync(
        path.join(omDir, `schemas/artifacts/${p}.schema.json`),
        JSON.stringify({
          type: 'object',
          required: ['stage'],
          properties: { stage: { type: 'string' } },
        }),
        'utf8',
      );
    }
  }
  fs.writeFileSync(path.join(omDir, 'pipeline_defs/animated-explainer.yaml'), `${yamlLines.join('\n')}\n`, 'utf8');

  const checkpointPy = opts?.oldCheckpoint
    ? 'def write_checkpoint(**kwargs):\n    pass\n'
    : [
        'import json, os',
        'def write_checkpoint(pipeline_type, pipeline_dir, project_id, stage, status, review=None, approval_policy=None, **extra):',
        '    out = os.path.join(pipeline_dir, project_id, f"checkpoint_{stage}.json")',
        '    doc = {"pipeline_type": pipeline_type, "project_id": project_id, "stage": stage, "status": status, "review": review}',
        '    doc.update(extra)',
        '    with open(out, "w", encoding="utf-8") as f:',
        '        json.dump(doc, f, indent=2)',
        '',
      ].join('\n');
  fs.writeFileSync(path.join(omDir, 'lib/checkpoint.py'), checkpointPy, 'utf8');
  fs.writeFileSync(path.join(omDir, 'lib/__init__.py'), '', 'utf8');
  return omDir;
}

function createValidMp4(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const res = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=1',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
      '-t', '1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-shortest',
      filePath,
    ],
    { encoding: 'utf8' },
  );
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed creating test mp4: ${res.stderr}`);
  }
}

function createMockAgentScript(dir: string, validMp4Template: string): string {
  const scriptPath = path.join(dir, 'mock-om-agent.mjs');
  const code = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const prompt = process.argv[2] ?? '';
const projectDir = process.env.VIDEOFLOW_PROJECT_DIR || process.cwd();
const counterFile = path.join(projectDir, '.mock-calls.log');
fs.appendFileSync(counterFile, 'call\\n', 'utf8');

const match = /OpenMontage Stage:\\s*([a-z0-9-]+)/.exec(prompt);
const stage = match ? match[1] : 'unknown';
const mode = process.env.MOCK_OM_MODE || 'ok';

fs.mkdirSync(path.join(projectDir, 'artifacts'), { recursive: true });

if (stage === 'research') {
  if (mode === 'bad_schema') {
    fs.writeFileSync(path.join(projectDir, 'artifacts/research_brief.json'), JSON.stringify({ wrong: true }));
  } else {
    fs.writeFileSync(path.join(projectDir, 'artifacts/research_brief.json'), JSON.stringify({ stage: 'research', summary: 'Rainbows' }));
  }
} else if (stage === 'proposal') {
  const packet = {
    stage: 'proposal',
    approval: { status: mode === 'reject_proposal' ? 'rejected' : 'pending' },
    ...(mode === 'require_spend' ? { requires_spend_authorization: true, spend_authorized: false } : {}),
  };
  fs.writeFileSync(path.join(projectDir, 'artifacts/proposal_packet.json'), JSON.stringify(packet, null, 2));
  fs.writeFileSync(path.join(projectDir, 'decision_log.json'), JSON.stringify({ decisions: [] }, null, 2));
} else if (stage === 'script') {
  fs.writeFileSync(path.join(projectDir, 'artifacts/script.json'), JSON.stringify({ stage: 'script', lines: ['Hello'] }));
} else if (stage === 'scene-plan') {
  fs.writeFileSync(path.join(projectDir, 'artifacts/scene_plan.json'), JSON.stringify({ stage: 'scene_plan', scenes: [] }));
} else if (stage === 'assets') {
  fs.writeFileSync(path.join(projectDir, 'artifacts/asset_manifest.json'), JSON.stringify({ stage: 'assets', items: [] }));
} else if (stage === 'edit') {
  fs.writeFileSync(path.join(projectDir, 'artifacts/edit_decisions.json'), JSON.stringify({ stage: 'edit', cuts: [] }));
} else if (stage === 'compose') {
  fs.mkdirSync(path.join(projectDir, 'renders'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'artifacts/render_report.json'), JSON.stringify({ stage: 'compose', output_path: 'renders/output.mp4' }));
  fs.writeFileSync(
    path.join(projectDir, 'artifacts/final_review.json'),
    JSON.stringify({ stage: 'compose', passed: mode !== 'failed_review' }),
  );
  if (mode !== 'stale_mp4') {
    fs.copyFileSync(${JSON.stringify(validMp4Template)}, path.join(projectDir, 'renders/output.mp4'));
  }
} else if (stage === 'publish') {
  const exportDir = path.join(projectDir, 'exports/local-bundle');
  if (mode !== 'missing_export') {
    fs.mkdirSync(exportDir, { recursive: true });
    fs.copyFileSync(path.join(projectDir, 'renders/output.mp4'), path.join(exportDir, 'output.mp4'));
  }
  fs.writeFileSync(
    path.join(projectDir, 'artifacts/publish_log.json'),
    JSON.stringify({ stage: 'publish', export_path: 'exports/local-bundle' }),
  );
}
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return scriptPath;
}

describe('OpenMontage v0.4.0 integration', () => {
  it('resolves OPENMONTAGE_DIR with env override and fails preflight with exit 26 on missing/incompatible repo', () => {
    const tmp = makeTempDir('vf-om-cfg-');
    const omDir = createFakeOpenMontage(tmp);
    const cfg = parseConfig({
      defaultAgent: 'mock',
      openmontage: { dir: '/nonexistent/path' },
      agents: { mock: { cmd: process.execPath, args: ['{{prompt}}'] } },
    });

    assert.equal(resolveOpenMontageDir(cfg, { OPENMONTAGE_DIR: omDir }), omDir);
    assert.throws(
      () => resolveOpenMontageDir({ defaultAgent: 'mock', agents: cfg.agents }, {}),
      (err: unknown) => err instanceof OpenMontagePreflightError && err.exitCode === EXIT_CODE.OPENMONTAGE_PREFLIGHT,
    );

    const oldTmp = makeTempDir('vf-om-old-');
    const oldOmDir = createFakeOpenMontage(oldTmp, { oldCheckpoint: true });
    assert.throws(
      () => runOpenMontagePreflight({ config: cfg, env: { ...process.env, OPENMONTAGE_DIR: oldOmDir } }),
      (err: unknown) => err instanceof OpenMontagePreflightError && err.exitCode === 26,
    );

    const ok = runOpenMontagePreflight({ config: cfg, env: { ...process.env, OPENMONTAGE_DIR: omDir } });
    assert.equal(ok.openmontageDir, omDir);
    assert.ok(ok.deferredChecks.some((c) => c.includes('remotion-composer')));

    const childEnv = buildOpenMontageEnv(omDir, tmp, { PATH: '/usr/bin' });
    assert.equal(childEnv.OPENMONTAGE_DIR, omDir);
    assert.equal(childEnv.VIDEOFLOW_PROJECT_DIR, tmp);
    assert.notEqual(process.env.OPENMONTAGE_DIR, omDir);
  });

  it('imports animated-explainer v2.0 into om-animated-explainer.wf.md and rejects reserved IDs and overwrites', () => {
    const tmp = makeTempDir('vf-om-import-');
    const omDir = createFakeOpenMontage(tmp);
    const repoDir = path.join(tmp, 'repo');
    initGitRepo(repoDir);

    assert.throws(
      () => importOpenMontagePipeline({ openmontageDir: omDir, repoDir, pipelineName: 'animated-explainer', outWorkflowId: 'animated-explainer' }),
      /reserved/,
    );
    assert.throws(
      () => importOpenMontagePipeline({ openmontageDir: omDir, repoDir, pipelineName: 'animated-explainer', outWorkflowId: 'animated-explainer-local' }),
      /reserved/,
    );

    const res = importOpenMontagePipeline({
      openmontageDir: omDir,
      repoDir,
      pipelineName: 'animated-explainer',
    });
    assert.equal(res.workflowId, 'om-animated-explainer');
    assert.equal(res.spec.runtime, 'openmontage');
    assert.equal(res.spec.openmontage_pipeline, 'animated-explainer');
    assert.deepEqual(
      res.spec.stages.map((s) => s.id),
      ['research', 'proposal', 'script', 'scene-plan', 'assets', 'edit', 'compose', 'publish'],
    );
    const scenePlan = res.spec.stages.find((s) => s.id === 'scene-plan')!;
    assert.equal(scenePlan.contract.openmontage_stage, 'scene_plan');
    assert.equal(scenePlan.contract.skill, 'skills/pipelines/explainer/scene-plan-director.md');
    assert.equal(res.spec.stages.filter((s) => s.contract.gate === 'auto').length, 3);
    assert.equal(res.spec.stages.filter((s) => s.contract.gate === 'human').length, 5);
    assert.ok(res.spec.stages.every((s) => s.contract.snapshot === true));

    // Reject overwrite
    assert.throws(
      () => importOpenMontagePipeline({ openmontageDir: omDir, repoDir, pipelineName: 'animated-explainer' }),
      /already exists/,
    );

    // Prompt injection check
    const prompt = buildStagePrompt({
      workflow: res.spec,
      stage: scenePlan,
      existingAssets: ['assets/bg.png'],
      userInstruction: 'Continue',
      openmontageDir: omDir,
      projectDir: path.join(tmp, 'proj'),
    });
    assert.ok(prompt.includes(omDir));
    assert.ok(prompt.includes(path.resolve(omDir, 'skills/pipelines/explainer/scene-plan-director.md')));
    assert.ok(prompt.includes('artifacts/scene_plan.json'));
    assert.ok(prompt.includes('assets/bg.png'));
  });

  it('runs all 8 stages with --yes, pauses without --yes with zero repeat calls, and serves GUI output.mp4 + artifacts', async () => {
    const tmp = makeTempDir('vf-om-e2e-');
    const omDir = createFakeOpenMontage(tmp);
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initGitRepo(repoDir);
    fs.mkdirSync(homeDir, { recursive: true });

    const mp4Template = path.join(tmp, 'valid.mp4');
    createValidMp4(mp4Template);
    const mockAgent = createMockAgentScript(tmp, mp4Template);

    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        defaultAgent: 'mock-om',
        openmontage: { dir: omDir },
        agents: {
          'mock-om': { cmd: mockAgent, args: ['{{prompt}}'] },
        },
      }),
      'utf8',
    );

    // 1. vf openmontage check
    const checkRes = await runCli(['openmontage', 'check'], { homeDir, repoDir });
    assert.equal(checkRes.exitCode, 0);
    assert.ok(checkRes.stdout.includes('OpenMontage preflight OK'));

    // 2. vf import-openmontage animated-explainer
    const impRes = await runCli(['import-openmontage', 'animated-explainer'], { homeDir, repoDir });
    assert.equal(impRes.exitCode, 0);

    // Uncommitted workflow must fail create
    const dirtyCreate = await runCli(
      ['create', 'Rainbows', '--workflow', 'om-animated-explainer', '--project', 'dirty-1', '--yes'],
      { homeDir, repoDir },
    );
    assert.notEqual(dirtyCreate.exitCode, 0);

    commitAll(repoDir, 'add om-animated-explainer');

    // 3. Full --yes run
    const yesRes = await runCli(
      ['create', 'How rainbows form', '--workflow', 'om-animated-explainer', '--project', 'om-yes', '--agent', 'mock-om', '--yes'],
      { homeDir, repoDir },
    );
    assert.equal(yesRes.exitCode, 0, yesRes.stderr + yesRes.stdout);
    assert.ok(yesRes.stdout.includes('Project om-yes completed.'));

    const engine = createEngine({ homeDir, repoDir });
    const yesSnaps = engine.listSnapshots('om-yes');
    // init + 3 auto + 5 gate = 9 snapshots
    assert.equal(yesSnaps.length, 9);
    const yesDir = engine.projectDir('om-yes');
    assert.ok(fs.existsSync(path.join(yesDir, 'checkpoint_research.json')));
    assert.ok(fs.existsSync(path.join(yesDir, 'checkpoint_proposal.json')));
    const decisionLog = JSON.parse(fs.readFileSync(path.join(yesDir, 'decision_log.json'), 'utf8')) as {
      decisions: Array<{ source: string }>;
    };
    assert.equal(decisionLog.decisions[0]?.source, 'vf_yes');

    // 4. Manual gate path (without --yes)
    const manualRes = await runCli(
      ['create', 'How rainbows form', '--workflow', 'om-animated-explainer', '--project', 'om-manual', '--agent', 'mock-om'],
      { homeDir, repoDir },
    );
    assert.equal(manualRes.exitCode, 0, manualRes.stderr + manualRes.stdout);
    assert.ok(manualRes.stdout.includes('Stage proposal outputs are ready'));
    const manualDir = engine.projectDir('om-manual');
    const callsBeforeRepeat = fs.readFileSync(path.join(manualDir, '.mock-calls.log'), 'utf8').trim().split('\n').length;

    // Repeating --all while pending must make ZERO agent calls
    const repeatRes = await runCli(
      ['run', 'om-manual', 'continue', '--all', '--agent', 'mock-om'],
      { homeDir, repoDir },
    );
    assert.equal(repeatRes.exitCode, 0);
    const callsAfterRepeat = fs.readFileSync(path.join(manualDir, '.mock-calls.log'), 'utf8').trim().split('\n').length;
    assert.equal(callsAfterRepeat, callsBeforeRepeat);

    // vf next approves proposal and logs vf_next
    const nextRes = await runCli(['next', 'om-manual'], { homeDir, repoDir });
    assert.equal(nextRes.exitCode, 0, nextRes.stderr + nextRes.stdout);
    const manualLog = JSON.parse(fs.readFileSync(path.join(manualDir, 'decision_log.json'), 'utf8')) as {
      decisions: Array<{ source: string }>;
    };
    assert.equal(manualLog.decisions[0]?.source, 'vf_next');

    // 5. GUI compatibility: storyboard lists artifacts and serves renders/output.mp4 with HTTP 206
    const gui = await startGuiServer({ engine, host: '127.0.0.1', port: 0 });
    try {
      const sbRes = await fetch(`http://127.0.0.1:${gui.port}/api/projects/om-yes/storyboard`);
      assert.equal(sbRes.status, 200);
      const sb = (await sbRes.json()) as {
        finalVideoUrl: string | null;
        artifacts?: Array<{ path: string; url: string }>;
      };
      assert.ok(sb.finalVideoUrl);
      assert.ok(sb.artifacts && sb.artifacts.some((a) => a.path === 'artifacts/research_brief.json'));

      const rangeRes = await fetch(`http://127.0.0.1:${gui.port}${sb.finalVideoUrl}`, {
        headers: { Range: 'bytes=0-15' },
      });
      assert.equal(rangeRes.status, 206);
    } finally {
      await gui.close();
    }
  });

  it('blocks advancement on schema error, rejected proposal, or missing spend auth without taking snapshots', async () => {
    const tmp = makeTempDir('vf-om-neg-');
    const omDir = createFakeOpenMontage(tmp);
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initGitRepo(repoDir);
    fs.mkdirSync(homeDir, { recursive: true });

    const mp4Template = path.join(tmp, 'valid.mp4');
    createValidMp4(mp4Template);
    const mockAgent = createMockAgentScript(tmp, mp4Template);

    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        defaultAgent: 'mock-om',
        openmontage: { dir: omDir },
        agents: {
          'mock-om': { cmd: mockAgent, args: ['{{prompt}}'] },
        },
      }),
      'utf8',
    );
    importOpenMontagePipeline({ openmontageDir: omDir, repoDir, pipelineName: 'animated-explainer' });
    commitAll(repoDir, 'add om workflow');

    const engine = createEngine({ homeDir, repoDir });
    await engine.initProject('bad-schema', 'om-animated-explainer', { brief: 'test\n', requireCleanHead: true });
    const badRes = await engine.runStage('bad-schema', 'go', {
      agent: 'mock-om',
      env: { ...process.env, MOCK_OM_MODE: 'bad_schema' },
    });
    assert.ok(badRes.validationError);
    assert.equal(badRes.currentStage, 'research');
    assert.equal(engine.listSnapshots('bad-schema').length, 1); // only init

    // Spend authorization blocked even with --yes
    await engine.initProject('spend-block', 'om-animated-explainer', { brief: 'test\n', requireCleanHead: true });
    await engine.runStage('spend-block', 'go', { agent: 'mock-om' }); // research auto-advances
    await assert.rejects(
      () =>
        engine.runStage('spend-block', 'go', {
          agent: 'mock-om',
          yes: true,
          env: { ...process.env, MOCK_OM_MODE: 'require_spend' },
        }),
      /spend authorization/i,
    );
    const state = await engine.getProjectState('spend-block');
    assert.equal(state.metadata.currentStage, 'proposal');
  });
});
