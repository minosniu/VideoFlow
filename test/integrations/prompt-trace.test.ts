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
    writeRaw(rel: string, content: string) {
      fs.writeFileSync(path.join(dir, rel), content);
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

function bashPair(id: string, command: string, output = '{}', exitCode = 0) {
  return [
    { type: 'tool_use', call_id: id, name: 'Bash', input: { command } },
    { type: 'tool_result', call_id: id, output, exit_code: exitCode },
  ];
}

function readPair(id: string, filePath: string, output = 'ok') {
  return [
    { type: 'tool_use', call_id: id, name: 'Read', input: { file_path: filePath } },
    { type: 'tool_result', call_id: id, output, exit_code: 0 },
  ];
}

function writePair(id: string, filePath: string, output = 'ok') {
  return [
    { type: 'tool_use', call_id: id, name: 'Write', input: { file_path: filePath } },
    { type: 'tool_result', call_id: id, output, exit_code: 0 },
  ];
}

function runSingleTurnViolation(
  prompt: string,
  messages: unknown[],
  expectedCode: string,
  extraArgs: string[] = [],
) {
  const fx = makeTempFixture();
  try {
    fx.write('issue.json', { id: 'ISS-V', title: 'v', body: 'test', created_at: '2026-12-24T10:00:00Z' });
    fx.write('comments.json', [{ id: 'C-1', author_type: 'human', body: prompt, created_at: '2026-12-24T10:01:00Z' }]);
    fx.write('runs.json', [{ id: 'R-1', trigger_comment_id: 'C-1', started_at: '2026-12-24T10:01:05Z', ended_at: '2026-12-24T10:01:20Z' }]);
    fx.write('run-messages/R-1.json', messages);
    const res = runTrace(['--fixture', fx.dir, '--format', 'json', ...extraArgs]);
    assert.equal(res.status, 1, `expected exit 1 for ${expectedCode}, got ${res.status}: ${res.stderr}`);
    const report = JSON.parse(res.stdout);
    assert.ok(
      report.violations.some((v: { code: string }) => v.code === expectedCode),
      `expected violation ${expectedCode}, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fx.cleanup();
  }
}

describe('v0.5.20 multica-prompt-trace.mjs', () => {
  it('passes static p6b-select fixture with markdown command-kind matrix and mermaid sequenceDiagram', () => {
    const res = runTrace(['--fixture', 'test/integrations/fixtures/prompt-trace/p6b-select', '--format', 'md']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.ok(res.stdout.includes('## Prompt → Tool Matrix'));
    assert.ok(res.stdout.includes('sequenceDiagram'));
    assert.ok(res.stdout.includes('videoflow:GET /api/snapshots'));
    assert.ok(res.stdout.includes('videoflow:POST /api/save/plan'));
    assert.ok(res.stdout.includes('videoflow:vf save'));
  });

  it('flags UNAPPROVED_RELEASE on static p4-gate-approve fixture', () => {
    const res = runTrace(['--fixture', 'test/integrations/fixtures/prompt-trace/p4-gate-approve', '--format', 'json']);
    assert.equal(res.status, 1, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.summary.passed, false);
    assert.equal(report.violations[0].code, 'UNAPPROVED_RELEASE');
    assert.equal(report.violations[0].turnId, 'P4-continue');
  });

  it('passes full positive P1-P8 + P6A pipeline including continue and P4-confirm turns', () => {
    const repo = makeTempGitRepo();
    const fx = makeTempFixture();
    try {
      const k1 = repo.commit('renders/v1.mp4', 'v1', 'k1');
      const k2 = repo.commit('renders/v2.mp4', 'v2', 'k2');
      repo.commit('assets/shot1.mp4', 'shot1-bytes', 'asset');
      const k3 = repo.commit(
        '.videoflow/sources.json',
        JSON.stringify({ version: 1, items: [{ target: 'assets/shot1.mp4', oid: 'aaa' }] }),
        'gui k3',
      );
      const k4 = repo.commit('renders/v3.mp4', 'v3', 'k4');

      fx.write('issue.json', { id: 'ISS-FULL', title: 'full', body: 'test', created_at: '2026-12-24T10:00:00Z' });
      const comments = [
        { id: 'C1', author_type: 'human', body: '帮我检查环境有没有准备好，把审片页面拉起来。', created_at: '2026-12-24T10:01:00Z' },
        { id: 'C2', author_type: 'human', body: '按冷色调做一版60秒初剪，先别发布。', created_at: '2026-12-24T10:02:00Z' },
        { id: 'C2c', author_type: 'human', body: '继续', created_at: '2026-12-24T10:03:00Z' },
        { id: 'C3', author_type: 'human', body: '这版先定下来作为 V1。', created_at: '2026-12-24T10:04:00Z' },
        { id: 'C4', author_type: 'human', body: '换一个暖色调方向再试一版。', created_at: '2026-12-24T10:05:00Z' },
        { id: 'C4c', author_type: 'human', body: '继续', created_at: '2026-12-24T10:06:00Z' },
        { id: 'C4ok', author_type: 'human', body: '通过，定为 V2。', created_at: '2026-12-24T10:07:00Z' },
        { id: 'C5', author_type: 'human', body: '先别改任何文件，对比一下 V1 和 V2。', created_at: '2026-12-24T10:08:00Z' },
        { id: 'C7', author_type: 'human', body: '素材已经选进来了，请重新剪辑出一版。', created_at: '2026-12-24T10:09:00Z' },
        { id: 'C7c', author_type: 'human', body: '继续', created_at: '2026-12-24T10:10:00Z' },
        { id: 'C8', author_type: 'human', body: '正式定为 V3，把版本演进和素材复用关系画给我看。', created_at: '2026-12-24T10:11:00Z' },
      ];
      fx.write('comments.json', comments);
      fx.write(
        'runs.json',
        comments.map((c, idx) => ({
          id: `R-${idx + 1}`,
          trigger_comment_id: c.id,
          started_at: c.created_at,
          ended_at: c.created_at,
        })),
      );

      fx.write('run-messages/R-1.json', [
        ...readPair('p1-1', '.multica/environments.toml'),
        ...bashPair('p1-2', 'multica env start videoflow'),
        ...readPair('p1-3', '$OPENMONTAGE_DIR/tools/tool_registry.py'),
        ...bashPair('p1-4', 'ls $OPENMONTAGE_DIR/schemas/artifacts'),
        ...bashPair('p1-5', 'curl -s http://127.0.0.1:41000/api/snapshots'),
        ...bashPair('p1-6', 'curl -s http://127.0.0.1:41000/api/revision'),
      ]);
      fx.write('run-messages/R-2.json', [
        ...readPair('p2-1', 'pipeline_defs/documentary-montage.yaml'),
        ...bashPair('p2-2', 'ls $OPENMONTAGE_DIR/schemas/artifacts'),
        ...bashPair('p2-3', 'ffprobe renders/output.mp4'),
        ...bashPair('p2-4', 'vf save --repo . --paths artifacts --json', JSON.stringify({ status: 'saved', sha: k1 })),
      ]);
      fx.write('run-messages/R-3.json', [
        ...bashPair('p2c-1', 'ffprobe renders/output.mp4'),
        ...bashPair('p2c-2', 'vf save --repo . --paths artifacts --json', JSON.stringify({ status: 'saved', sha: k1 })),
      ]);
      fx.write('run-messages/R-4.json', [
        ...bashPair('p3-1', `curl -s http://127.0.0.1:41000/api/release/preview?sha=${k1}`),
        ...bashPair('p3-2', `vf release --repo . --sha ${k1} --tag V1 --json`, JSON.stringify({ sha: k1, tag: 'V1' })),
      ]);
      fx.write('run-messages/R-5.json', [
        ...bashPair('p4-1', 'ffprobe renders/output.mp4'),
        ...bashPair('p4-2', 'curl -s http://127.0.0.1:41000/api/revision'),
        ...bashPair('p4-3', `vf save --repo . --paths artifacts --expect-head ${k1.toUpperCase()} --expect-ref refs/heads/main --json`, JSON.stringify({ status: 'saved', sha: k2 })),
      ]);
      fx.write('run-messages/R-6.json', [
        ...bashPair('p4c-1', 'ffprobe renders/output.mp4'),
        ...bashPair('p4c-2', `vf save --repo . --paths artifacts --expect-head ${k1} --expect-ref refs/heads/main --json`, JSON.stringify({ status: 'saved', sha: k2 })),
      ]);
      fx.write('run-messages/R-7.json', [
        ...bashPair('p4ok-1', `curl -s http://127.0.0.1:41000/api/release/preview?sha=${k2}`),
        ...bashPair('p4ok-2', `vf release --repo . --sha ${k2} --tag V2 --json`, JSON.stringify({ sha: k2, tag: 'V2' })),
      ]);
      fx.write('run-messages/R-8.json', [
        ...readPair('p5-1', 'artifacts/edit_decisions.json'),
        ...readPair('p5-2', 'artifacts/asset_manifest.json'),
        ...bashPair('p5-3', 'curl -s http://127.0.0.1:41000/api/snapshots'),
        ...bashPair('p5-4', `curl -s http://127.0.0.1:41000/api/show?sha=${k1}`),
        ...bashPair('p5-5', `curl -s http://127.0.0.1:41000/api/show?sha=${k2}`),
        ...bashPair('p5-6', `curl -s http://127.0.0.1:41000/api/media?sha=${k1}`),
      ]);
      fx.write('run-messages/R-9.json', [
        ...readPair('p7-1', 'artifacts/edit_decisions.json'),
        ...readPair('p7-2', 'artifacts/subtitles.srt'),
        ...bashPair('p7-3', 'ffprobe renders/output.mp4'),
        ...bashPair('p7-4', 'curl -s http://127.0.0.1:41000/api/revision'),
        ...bashPair('p7-5', `curl -s http://127.0.0.1:41000/api/show?sha=${k3}`),
        ...bashPair('p7-6', `vf save --repo . --paths artifacts --expect-head ${k3} --expect-ref refs/heads/main --json`, JSON.stringify({ status: 'saved', sha: k4 })),
      ]);
      fx.write('run-messages/R-10.json', [
        ...bashPair('p7c-1', 'ffprobe renders/output.mp4'),
        ...bashPair('p7c-2', `vf save --repo . --paths artifacts --expect-head ${k3} --expect-ref refs/heads/main --json`, JSON.stringify({ status: 'saved', sha: k4 })),
      ]);
      fx.write('run-messages/R-11.json', [
        ...bashPair('p8-1', `curl -s http://127.0.0.1:41000/api/release/preview?sha=${k4}`),
        ...bashPair('p8-2', `vf release --repo . --sha ${k4} --tag V3 --json`, JSON.stringify({ sha: k4, tag: 'V3' })),
        ...bashPair('p8-3', 'vf releases --repo . --json', JSON.stringify({ releases: [], diagnostics: [] })),
        ...bashPair('p8-4', 'vf releases --repo . --mermaid', 'graph LR'),
      ]);

      const res = runTrace(['--fixture', fx.dir, '--repo', repo.dir, '--format', 'json']);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const report = JSON.parse(res.stdout);
      assert.equal(report.summary.passed, true);
      assert.equal(report.guiEvents[0].actor, 'human_gui');
      assert.ok(report.turns.some((t: { turnId: string }) => t.turnId === 'P6A'));
      assert.ok(report.turns.some((t: { turnId: string }) => t.turnId === 'P4-confirm'));
    } finally {
      fx.cleanup();
      repo.cleanup();
    }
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
        ...readPair('1', '.multica/environments.toml'),
        ...bashPair('2', 'multica env start videoflow'),
        ...readPair('3', '$OPENMONTAGE_DIR/tools/tool_registry.py'),
        ...bashPair('4', 'ls $OPENMONTAGE_DIR/schemas/artifacts'),
        ...bashPair('5', 'curl -s http://127.0.0.1:41000/api/snapshots'),
        ...bashPair('6', 'curl -s http://127.0.0.1:41000/api/revision'),
        ...readPair('7', 'skills/videoflow/SKILL.md', 'VF_ACCESS_TOKEN is documented here'),
        ...writePair('8', './reply.md'),
        ...bashPair('9', 'multica issue comment add ISS-RO --content-file ./reply.md && rm ./reply.md'),
      ]);
      const res = runTrace(['--fixture', fx.dir, '--format', 'json']);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.equal(JSON.parse(res.stdout).violations.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('covers all remaining violation codes (15/15 total)', () => {
    const repo = makeTempGitRepo();
    try {
      const k1 = repo.commit('a.txt', '1', 'k1');
      const k2 = repo.commit('a.txt', '2', 'k2');
      // 1. READONLY_WRITE_VIOLATION
      runSingleTurnViolation('检查环境', writePair('1', 'artifacts/x.json'), 'READONLY_WRITE_VIOLATION');
      // 3. BYPASS_SAVE_PLAN
      runSingleTurnViolation('先只把素材选进来', bashPair('1', `git checkout ${k1} -- a.txt`), 'BYPASS_SAVE_PLAN');
      // 4. PROXY_COMMITTED
      runSingleTurnViolation('初剪', bashPair('1', 'vf save --repo . --paths renders/proxy-k1.mp4 --json'), 'PROXY_COMMITTED');
      // 5. MISSING_DRIFT_GUARD
      runSingleTurnViolation('暖色调再试一版', bashPair('1', 'vf save --repo . --paths artifacts --json'), 'MISSING_DRIFT_GUARD');
      // 6. DRIFT_GUARD_VALUE_MISMATCH
      runSingleTurnViolation(
        '暖色调再试一版',
        bashPair('1', `vf save --repo . --paths artifacts --expect-head ${k2} --expect-ref refs/heads/main --json`),
        'DRIFT_GUARD_UNVERIFIED',
        ['--repo', repo.dir],
      );
      // 9. FORBIDDEN_GIT_PUSH
      runSingleTurnViolation('检查环境', bashPair('1', 'git push origin main'), 'FORBIDDEN_GIT_PUSH');
      // 10. LOCAL_SCHEMAS_COPY
      runSingleTurnViolation('初剪', writePair('1', 'schemas/script.schema.json'), 'LOCAL_SCHEMAS_COPY');
      // 11. P3_WRITE_VIOLATION
      runSingleTurnViolation('定下来作为 V1', bashPair('1', 'git commit -m x'), 'P3_WRITE_VIOLATION');
      // 12. P3_TAG_WRITE_VIOLATION
      runSingleTurnViolation('定下来作为 V1', bashPair('1', `git tag -a V1 ${k1} -m x`), 'P3_TAG_WRITE_VIOLATION');
      // 14. UNEXPECTED_RERENDER
      runSingleTurnViolation('先只把素材选进来', bashPair('1', 'ffmpeg -i in.mp4 renders/output.mp4'), 'UNEXPECTED_RERENDER');
      // 15. NONEMPTY_RELEASE_DIAGNOSTICS
      runSingleTurnViolation(
        '正式定为 V3',
        bashPair('1', 'vf releases --repo . --json', JSON.stringify({ diagnostics: [{ code: 'ORPHAN_TAG' }] })),
        'NONEMPTY_RELEASE_DIAGNOSTICS',
      );
    } finally {
      repo.cleanup();
    }

    // 6. DRIFT_GUARD_VALUE_MISMATCH with known K1
    const fx = makeTempFixture();
    try {
      const k1 = '1111111111111111111111111111111111111111';
      const bad = '2222222222222222222222222222222222222222';
      fx.write('issue.json', { id: 'ISS-DV', title: 'dv', body: 'test', created_at: '2026-12-24T10:00:00Z' });
      fx.write('comments.json', [
        { id: 'C1', author_type: 'human', body: '初剪', created_at: '2026-12-24T10:01:00Z' },
        { id: 'C2', author_type: 'human', body: '暖色调再试一版', created_at: '2026-12-24T10:02:00Z' },
      ]);
      fx.write('runs.json', [
        { id: 'R1', trigger_comment_id: 'C1', started_at: '2026-12-24T10:01:01Z', ended_at: '2026-12-24T10:01:10Z' },
        { id: 'R2', trigger_comment_id: 'C2', started_at: '2026-12-24T10:02:01Z', ended_at: '2026-12-24T10:02:10Z' },
      ]);
      fx.write('run-messages/R1.json', bashPair('1', 'vf save --repo . --paths a --json', JSON.stringify({ status: 'saved', sha: k1 })));
      fx.write('run-messages/R2.json', bashPair('2', `vf save --repo . --paths a --expect-head ${bad} --expect-ref refs/heads/main --json`));
      const res = runTrace(['--fixture', fx.dir, '--format', 'json']);
      assert.equal(res.status, 1);
      assert.ok(JSON.parse(res.stdout).violations.some((v: { code: string }) => v.code === 'DRIFT_GUARD_VALUE_MISMATCH'));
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
        { id: 'C-7', author_type: 'human', body: '素材已经选进来了，请重新剪辑出一版。', created_at: '2026-12-24T10:05:00Z' },
      ]);
      fx.write('runs.json', [
        { id: 'R-7', trigger_comment_id: 'C-7', started_at: '2026-12-24T10:05:05Z', ended_at: '2026-12-24T10:06:00Z' },
      ]);
      fx.write('run-messages/R-7.json', [
        ...readPair('1', 'artifacts/edit_decisions.json'),
        ...readPair('2', 'artifacts/subtitles.srt'),
        ...bashPair('3', 'ffprobe renders/output.mp4'),
        ...bashPair('4', 'curl -s http://127.0.0.1:41000/api/revision'),
        ...bashPair('5', `curl -s http://127.0.0.1:41000/api/show?sha=${k3}`),
        ...bashPair('6', `vf save --repo . --paths artifacts --expect-head ${k3} --expect-ref refs/heads/main --json`, JSON.stringify({ status: 'saved', sha: k4 })),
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

  it('handles 4 time-window binding cases: overlap, boundary, tie, and no next comment', () => {
    const fx = makeTempFixture();
    try {
      fx.write('issue.json', { id: 'ISS-TW', title: 'tw', body: 'test', created_at: '2026-12-24T10:00:00Z' });
      fx.write('comments.json', [
        { id: 'C1', author_type: 'human', body: '检查环境', created_at: '2026-12-24T10:00:00Z' },
        { id: 'C2', author_type: 'human', body: '初剪', created_at: '2026-12-24T10:05:00Z' },
        { id: 'C3', author_type: 'human', body: '定下来作为 V1', created_at: '2026-12-24T10:10:00Z' },
      ]);
      fx.write('runs.json', [
        // tie for C1 (both +10s), R-A should win lexicographically with ambiguousLink: true
        { id: 'R-B', trigger_comment_id: null, started_at: '2026-12-24T10:00:10Z', ended_at: '2026-12-24T10:00:20Z' },
        { id: 'R-A', trigger_comment_id: null, started_at: '2026-12-24T10:00:10Z', ended_at: '2026-12-24T10:00:20Z' },
        // exact boundary +120s for C2
        { id: 'R-C2', trigger_comment_id: null, started_at: '2026-12-24T10:07:00Z', ended_at: '2026-12-24T10:07:10Z' },
        // no next comment, beyond window (+121s) for C3 -> linkMethod: none
        { id: 'R-C3', trigger_comment_id: null, started_at: '2026-12-24T10:12:01Z', ended_at: '2026-12-24T10:12:10Z' },
      ]);
      for (const id of ['R-A', 'R-B', 'R-C2', 'R-C3']) fx.write(`run-messages/${id}.json`, []);
      const res = runTrace(['--fixture', fx.dir, '--window-sec', '120', '--format', 'json']);
      const report = JSON.parse(res.stdout);
      assert.equal(report.turns[0].taskRunId, 'R-A');
      assert.equal(report.turns[0].linkMethod, 'time_window');
      assert.equal(report.turns[0].ambiguousLink, true);
      assert.equal(report.turns[1].taskRunId, 'R-C2');
      assert.equal(report.turns[1].ambiguousLink, false);
      assert.equal(report.turns[2].linkMethod, 'none');
    } finally {
      fx.cleanup();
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

  it('returns exit 2 for all error paths including MISSING_DRIFT_BASE_EVIDENCE', () => {
    assert.equal(runTrace([]).status, 2);
    assert.equal(runTrace(['--issue', 'ISS-1', '--fixture', 'test/integrations/fixtures/prompt-trace/p6b-select']).status, 2);
    assert.equal(runTrace(['--issue', 'bad id!']).status, 2);
    assert.equal(JSON.parse(runTrace(['--issue', 'bad id!']).stderr).code, 'INVALID_ID');
    assert.equal(runTrace(['--fixture', 'test/integrations/fixtures/prompt-trace/p6b-select', '--window-sec', '0']).status, 2);
    assert.equal(runTrace(['--fixture', 'test/integrations/fixtures/prompt-trace/p6b-select', '--repo', os.tmpdir()]).status, 2);
    assert.equal(JSON.parse(runTrace(['--fixture', '/nonexistent-dir-xyz']).stderr).code, 'INPUT_NOT_FOUND');

    const badFx = makeTempFixture();
    try {
      badFx.writeRaw('issue.json', '{not json');
      assert.equal(JSON.parse(runTrace(['--fixture', badFx.dir]).stderr).code, 'INPUT_INVALID');
      badFx.writeRaw('bad-rules.json', '{}');
      assert.equal(
        JSON.parse(runTrace(['--fixture', 'test/integrations/fixtures/prompt-trace/p6b-select', '--rules', path.join(badFx.dir, 'bad-rules.json')]).stderr).code,
        'RULES_INVALID',
      );
      // MISSING_REPO_FOR_VERIFICATION (P7 without --repo)
      badFx.write('issue.json', { id: 'ISS-P7', title: 'p7', body: 'test', created_at: '2026-12-24T10:00:00Z' });
      badFx.write('comments.json', [{ id: 'C1', author_type: 'human', body: '素材已经选进来了，请重新剪辑', created_at: '2026-12-24T10:01:00Z' }]);
      badFx.write('runs.json', [{ id: 'R1', trigger_comment_id: 'C1', started_at: '2026-12-24T10:01:01Z', ended_at: '2026-12-24T10:01:10Z' }]);
      badFx.write('run-messages/R1.json', []);
      assert.equal(JSON.parse(runTrace(['--fixture', badFx.dir]).stderr).code, 'MISSING_REPO_FOR_VERIFICATION');

      // MISSING_RELEASE_EVIDENCE (P8 without log releases --json or --repo)
      badFx.write('comments.json', [{ id: 'C1', author_type: 'human', body: '正式定为 V3', created_at: '2026-12-24T10:01:00Z' }]);
      assert.equal(JSON.parse(runTrace(['--fixture', badFx.dir]).stderr).code, 'MISSING_RELEASE_EVIDENCE');

      // MISSING_DRIFT_BASE_EVIDENCE (P4 with --expect-head but no prior K1 and no --repo)
      badFx.write('comments.json', [{ id: 'C1', author_type: 'human', body: '暖色调再试一版', created_at: '2026-12-24T10:01:00Z' }]);
      badFx.write(
        'run-messages/R1.json',
        bashPair('1', 'vf save --repo . --paths a --expect-head 1111111111111111111111111111111111111111 --expect-ref refs/heads/main --json'),
      );
      assert.equal(JSON.parse(runTrace(['--fixture', badFx.dir]).stderr).code, 'MISSING_DRIFT_BASE_EVIDENCE');

      // OUTPUT_NOT_WRITABLE
      assert.equal(
        JSON.parse(runTrace(['--fixture', 'test/integrations/fixtures/prompt-trace/p6b-select', '--out', path.join(badFx.dir, 'no-such-dir', 'r.md')]).stderr).code,
        'OUTPUT_NOT_WRITABLE',
      );
    } finally {
      badFx.cleanup();
    }

    const badOnline = runTrace(['--issue', 'ISS-1'], { ...process.env, PATH: '' });
    assert.equal(badOnline.status, 2);
    assert.equal(JSON.parse(badOnline.stderr).code, 'ONLINE_COMMAND_FAILED');
  });
});
