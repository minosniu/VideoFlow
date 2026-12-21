import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function runAdapter(comments: unknown[], outFile: string, expectedCode = 'C1'): { status: number; stderr: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-adapter-stub-'));
  const stub = path.join(tmp, 'multica-stub.sh');
  const dataFile = path.join(tmp, 'comments.json');
  fs.writeFileSync(dataFile, JSON.stringify(comments), 'utf8');
  fs.writeFileSync(stub, `#!/usr/bin/env bash\ncat "${dataFile}"\n`, { mode: 0o755 });
  try {
    execFileSync(
      process.execPath,
      [
        path.resolve('integrations/multica/adapter/verify-approval.mjs'),
        '--issue', 'ISSUE-116',
        '--comment', 'cmt-1',
        '--code', expectedCode,
        '--task', 'task-1',
        '--decision', 'pre_tag',
        '--digest', 'a'.repeat(40),
        '--op-key', 'task-1:pre_tag:' + 'a'.repeat(40),
        '--authorized-authors', 'creator-1',
        '--out', outFile,
      ],
      {
        env: { ...process.env, MULTICA_CLI_PATH: stub },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    return { status: 0, stderr: '' };
  } catch (err: unknown) {
    const e = err as { status?: number; stderr?: string };
    return { status: e.status ?? 1, stderr: String(e.stderr ?? '') };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('v0.5.3 L3 adapter: accepts exact approval and rejects edited/deleted/non-member/ambiguous comments', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-adapter-out-'));
  try {
    const okOut = path.join(outDir, 'ok.json');
    const ok = runAdapter(
      [{ id: 'cmt-1', author_id: 'creator-1', author_type: 'member', content: '批准 C1', revision: 1 }],
      okOut,
    );
    assert.equal(ok.status, 0);
    const cred = JSON.parse(fs.readFileSync(okOut, 'utf8')) as { commentRevision: number };
    assert.equal(cred.commentRevision, 1);

    const edited = runAdapter(
      [{ id: 'cmt-1', author_id: 'creator-1', author_type: 'member', content: '批准 C1', revision: 3 }],
      path.join(outDir, 'edited.json'),
    );
    assert.notEqual(edited.status, 0);
    assert.match(edited.stderr, /APPROVAL_COMMENT_EDITED/);

    const badCases: Array<Record<string, unknown>> = [
      { id: 'cmt-1', author_id: 'creator-1', author_type: 'member', content: '不通过 C1', revision: 1 },
      { id: 'cmt-1', author_id: 'creator-1', author_type: 'member', content: 'do not approve C1', revision: 1 },
      { id: 'cmt-1', author_id: 'creator-1', author_type: 'member', content: '批准 C2，C1 再改改', revision: 1 },
      { id: 'cmt-1', author_id: 'creator-1', author_type: 'member', content: '可以批准 C1 吗？', revision: 1 },
      { id: 'cmt-1', author_id: 'creator-1', author_type: 'member', content: '批准 C1', deleted_at: '2026-12-20T00:00:00Z', revision: 1 },
      { id: 'cmt-1', author_id: 'creator-1', content: '批准 C1', revision: 1 },
    ];
    for (const c of badCases) {
      const res = runAdapter([c], path.join(outDir, 'bad.json'));
      assert.notEqual(res.status, 0, `expected failure for ${JSON.stringify(c)}`);
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
