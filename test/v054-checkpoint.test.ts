import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveOpenMontagePython } from '../src/openmontage.js';

const omDir = process.env.OPENMONTAGE_DIR ?? '/Users/labuser/VideoFlowProjects/OpenMontage';
const hasLiveOm = fs.existsSync(path.join(omDir, 'lib', 'checkpoint.py'));

test(
  'B7 live OpenMontage: write_checkpoint promotes awaiting_human -> completed preserving artifacts, metadata, and history',
  { skip: !hasLiveOm ? 'OPENMONTAGE_DIR not available' : false },
  () => {
    const pyBin = resolveOpenMontagePython(omDir);
    assert.ok(pyBin, `resolveOpenMontagePython failed for ${omDir}`);

    const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v054-b7-'));
    const projectDir = path.join(tmpParent, 'proj-b7');
    fs.mkdirSync(projectDir, { recursive: true });
    try {
      const ckptPath = path.join(projectDir, 'checkpoint_publish.json');
      const origArtifacts = {
        publish_log: {
          version: '1.0',
          entries: [
            {
              platform: 'local',
              status: 'exported',
              export_path: 'exports/final.mp4',
              timestamp: '2026-12-21T00:00:00Z',
            },
          ],
        },
      };
      fs.writeFileSync(
        ckptPath,
        JSON.stringify(
          {
            project_id: 'proj-b7',
            stage: 'publish',
            status: 'awaiting_human',
            human_approved: false,
            artifacts: origArtifacts,
            metadata: { prior_note: 'keep-me' },
            timestamp: '2026-12-21T00:00:00Z',
          },
          null,
          2,
        ),
        'utf8',
      );

      const pyScript = [
        'import sys, json',
        'from pathlib import Path',
        `sys.path.insert(0, ${JSON.stringify(omDir)})`,
        'from lib.checkpoint import write_checkpoint',
        `artifacts = json.loads(${JSON.stringify(JSON.stringify(origArtifacts))})`,
        'meta = {"prior_note": "keep-me", "approved_by": "member-1", "approval_comment_id": "cmt-b7"}',
        `write_checkpoint(Path(${JSON.stringify(tmpParent)}), "proj-b7", "publish", "completed", artifacts, human_approved=True, metadata=meta)`,
      ].join('\n');

      execFileSync(pyBin, ['-c', pyScript], { cwd: projectDir, stdio: 'pipe' });

      const after = JSON.parse(fs.readFileSync(ckptPath, 'utf8')) as {
        status: string;
        human_approved: boolean;
        artifacts: unknown;
        metadata: Record<string, unknown>;
      };
      assert.equal(after.status, 'completed');
      assert.equal(after.human_approved, true);
      assert.deepEqual(after.artifacts, origArtifacts);
      assert.equal(after.metadata.prior_note, 'keep-me');
      assert.equal(after.metadata.approved_by, 'member-1');
      assert.equal(after.metadata.approval_comment_id, 'cmt-b7');

      const historyDir = path.join(projectDir, 'history');
      assert.ok(fs.existsSync(historyDir));
      const historyFiles = fs.readdirSync(historyDir);
      assert.ok(historyFiles.length >= 1);
      assert.match(historyFiles[0]!, /^checkpoint_publish_.*\.json$/);
    } finally {
      fs.rmSync(tmpParent, { recursive: true, force: true });
    }
  },
);
