import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();
const SCRIPT = path.join(ROOT, 'scripts', 'trace', 'multica-prompt-trace.mjs');

function runTrace(args: string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: env ?? process.env,
  });
}

function makeTempFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-trace-fx-'));
  fs.mkdirSync(path.join(dir, 'run-messages'), { recursive: true });
  return {
    dir,
    write(rel: string, data: unknown) {
      fs.writeFileSync(path.join(dir, rel), JSON.stringify(data, null, 2));
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-trace-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return {
    dir,
    commit(rel: string, content: string, msg: string) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      execFileSync('git', ['add', rel], { cwd: dir });
      execFileSync('git', ['commit', '-m', msg], { cwd: dir });
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('v0.5.20 multica-prompt-trace.mjs', () => {
  it('passes static p6b-select fixture with markdown matrix and mermaid sequenceDiagram', () => {
    const res = runTrace(['--fixture', 'test/fixtures/prompt-trace/p6b-select', '--format', 'md']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.ok(res.stdout.includes('## Prompt → Tool Matrix'));
    assert.ok(res.stdout.includes('sequenceDiagram'));
  });

  it('flags UNAPPROVED_RELEASE on static p4-gate-approve fixture', () => {
    const res = runTrace(['--fixture', 'test/fixtures/prompt-trace/p4-gate-approve', '--format', 'json']);
    assert.equal(res.status, 1, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.summary.passed, false);
    assert.equal(report.violations[0].code, 'UNAPPROVED_RELEASE');
    assert.equal(report.violations[0].turnId, 'P4-continue');
  });

  it('exempts reply.md write/rm in read-only P1/P5 turns and ignores SKILL.md bare token words', () => {
    const fx = makeTempFixture();
    try {
      fx.write('issue.json', { id: 'ISS-RO', title: 'ro', body: 'test', created_at: '2026-12-24T10:00:00Z' });
      fx.write('comments.json', [
        { id: 'C-1', author_type: 'member', content: '帮我检查环境有没有准备好，把审片页面拉起来给我链接。', created_at: '2026-12-24T10:01:00Z' },
      ]);
      fx.write('runs.json', [
        { id: 'R-1', trigger_comment_id: 'C-1', started_at: '2026-12-24T10:01:05Z', completed_at: '2026-12-24T10:01:20Z' },
      ]);
      fx.write('run-messages/R-1.json', [
        { type: 'tool_use', call_id: '1', tool: 'Read', input: { file_path: '.multica/environments.toml' } },
        { type: 'tool_result', call_id: '1', output: 'ok' },
        { type: 'tool_use', call_id: '2', tool: 'Bash', input: { command: 'multica env start videoflow' } },
        { type: 'tool_result', call_id: '2', output: 'started' },
        { type: 'tool_use', call_id: '3', tool: 'Read', input: { file_path: '$OPENMONTAGE_DIR/tools/tool_registry.py' } },
        { type: 'tool_result', call_id: '3', output: 'ok' },
        { type: 'tool_use', call_id: '4', tool: 'Bash', input: { command: 'ls $OPENMONTAGE_DIR/schemas/artifacts' } },
        { type: 'tool_result', call_id: '4', output: 'ok' },
        { type: 'tool_use', call_id: '5', tool: 'Bash', input: { command: 'curl -s http://127.0.0.1:41000/api/snapshots' } },
        { type: 'tool_result', call_id: '5', output: '{}' },
        { type: 'tool_use', call_id: '6', tool: 'Bash', input: { command: 'curl -s http://127.0.0.1:41000/api/revision' } },
        { type: 'tool_result', call_id: '6', output: '{}' },
        { type: 'tool_use', call_id: '7', tool: 'Read', input: { file_path: 'skills/videoflow/SKILL.md' } },
        { type: 'tool_result', call_id: '7', output: 'VF_ACCESS_TOKEN is documented here, no value' },
        { type: 'tool_use', call_id: '8', tool: 'Write', input: { file_path: './reply.md' } },
        { type: 'tool_result', call_id: '8', output: 'ok' },
        { type: 'tool_use', call_id: '9', tool: 'Bash', input: { command: 'multica issue comment add ISS-RO --content-file ./reply.md && rm ./reply.md' } },
        { type: 'tool_result', call_id: '9', output: 'ok' },
      ]);
      const res = runTrace(['--fixture', fx.dir, '--format', 'json']);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const report = JSON.parse(res.stdout);
      assert.equal(report.violations.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('detects human_gui K3 commit and TARGET_MODIFIED between K3 and K4', () => {
    const repo = makeTempGitRepo();
    const fx = makeTempFixture();
    try {
      repo.commit('assets/shot1.mp4', 'v1-bytes', 'v1 asset');
      const k3 = repo.commit(
        '.videoflow/sources.json',
        JSON.stringify({ version: 1, items: [{ target: 'assets/shot1.mp4', oid: 'aaa' }] }),
        'gui save k3',
      );
      const k4 = repo.commit('assets/shot1.mp4', 'tampered-bytes', 'tamper target in k4');

      fx.write('issue.json', { id: 'ISS-GUI', title: 'gui', body: 'test', created_at: '2026-12-24T10:00:00Z' });
      fx.write('comments.json', [
        { id: 'C-7', author_type: 'human', body: '素材已经选进来了，请基于刚才挑出来的这些素材重新剪辑、重新出一版 60 秒成片。', created_at: '2026-12-24T10:05:00Z' },
      ]);
      fx.write('runs.json', [
        { id: 'R-7', trigger_comment_id: 'C-7', started_at: '2026-12-24T10:05:05Z', ended_at: '2026-12-24T10:06:00Z' },
      ]);
      fx.write('run-messages/R-7.json', [
        { type: 'tool_use', call_id: '1', name: 'Read', input: { file_path: 'artifacts/edit_decisions.json' } },
        { type: 'tool_result', call_id: '1', output: '{}', exit_code: 0 },
        { type: 'tool_use', call_id: '2', name: 'Read', input: { file_path: 'artifacts/subtitles.srt' } },
        { type: 'tool_result', call_id: '2', output: 'ok', exit_code: 0 },
        { type: 'tool_use', call_id: '3', name: 'Bash', input: { command: 'ffprobe renders/output.mp4' } },
        { type: 'tool_result', call_id: '3', output: 'ok', exit_code: 0 },
        { type: 'tool_use', call_id: '4', name: 'Bash', input: { command: 'curl -s http://127.0.0.1:41000/api/revision' } },
        { type: 'tool_result', call_id: '4', output: '{}', exit_code: 0 },
        { type: 'tool_use', call_id: '5', name: 'Bash', input: { command: `curl -s http://127.0.0.1:41000/api/show?sha=${k3}` } },
        { type: 'tool_result', call_id: '5', output: '{}', exit_code: 0 },
        { type: 'tool_use', call_id: '6', name: 'Bash', input: { command: `vf save --repo . --paths artifacts --expect-head ${k3} --expect-ref refs/heads/main --json` } },
        { type: 'tool_result', call_id: '6', output: JSON.stringify({ status: 'saved', sha: k4 }), exit_code: 0 },
      ]);
      const res = runTrace(['--fixture', fx.dir, '--repo', repo.dir, '--format', 'json']);
      assert.equal(res.status, 1, res.stderr || res.stdout);
      const report = JSON.parse(res.stdout);
      assert.equal(report.guiEvents.length, 1);
      assert.equal(report.guiEvents[0].actor, 'human_gui');
      assert.equal(report.guiEvents[0].sha, k3.toLowerCase());
      assert.ok(report.violations.some((v: { code: string }) => v.code === 'TARGET_MODIFIED'));
    } finally {
      fx.cleanup();
      repo.cleanup();
    }
  });

  it('redacts tokens in comments, commands, and outputs', () => {
    const fx = makeTempFixture();
    try {
      fx.write('issue.json', { id: 'ISS-REDACT', title: 'redact', body: 'test', created_at: '2026-12-24T10:00:00Z' });
      fx.write('comments.json', [
        { id: 'C-1', author_type: 'agent', body: 'https://example.com/?sha=abc&token=SECRET123', created_at: '2026-12-24T10:01:00Z' },
      ]);
      fx.write('runs.json', []);
      const res = runTrace(['--fixture', fx.dir, '--format', 'json']);
      assert.equal(res.status, 1);
      assert.equal(res.stdout.includes('SECRET123'), false);
      const report = JSON.parse(res.stdout);
      assert.ok(report.redactions.length >= 1);
      assert.ok(report.violations.some((v: { code: string }) => v.code === 'TOKEN_LEAK_IN_LINK'));
    } finally {
      fx.cleanup();
    }
  });

  it('returns exit 2 for invalid args, conflicting sources, bad window-sec, non-git repo, and missing online CLI', () => {
    assert.equal(runTrace([]).status, 2);
    assert.equal(runTrace(['--issue', 'ISS-1', '--fixture', 'test/fixtures/prompt-trace/p6b-select']).status, 2);
    assert.equal(runTrace(['--fixture', 'test/fixtures/prompt-trace/p6b-select', '--window-sec', '0']).status, 2);
    assert.equal(runTrace(['--fixture', 'test/fixtures/prompt-trace/p6b-select', '--repo', os.tmpdir()]).status, 2);
    const badOnline = runTrace(['--issue', 'ISS-1'], { ...process.env, PATH: '' });
    assert.equal(badOnline.status, 2);
    assert.equal(JSON.parse(badOnline.stderr).code, 'ONLINE_COMMAND_FAILED');
  });
});
