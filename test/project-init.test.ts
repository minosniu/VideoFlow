import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { git, initReadyProject, makeTempProject } from './helpers/archive.js';

describe('R2 project init', () => {
  it('creates an init snapshot, attempt branch, and format-1 records', async () => {
    const project = makeTempProject();
    fs.writeFileSync(
      path.join(project.repoDir, 'project.json'),
      `${JSON.stringify({ project_id: project.projectId, pipeline_type: 'animated-explainer' }, null, 2)}\n`,
    );
    const attemptSha = await initReadyProject(project);
    assert.equal(git(project.repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'], project.env), 'attempt/first-cut');
    assert.equal(attemptSha.length, 40);

    const attrs = fs.readFileSync(path.join(project.repoDir, '.gitattributes'), 'utf8');
    assert.match(attrs, /\*\.mp4 filter=lfs/);
    assert.match(attrs, /\*\.MP4 filter=lfs/);
    assert.match(attrs, /\*\.srt text/);
    assert.equal(attrs.includes('assets/**'), false);
    assert.equal(attrs.includes('renders/**'), false);

    const attempt = JSON.parse(
      fs.readFileSync(path.join(project.repoDir, 'videoflow/attempts/first-cut.json'), 'utf8'),
    ) as { startSha: string; attemptId: string };
    const change = JSON.parse(
      fs.readFileSync(path.join(project.repoDir, 'videoflow/changes/initial-production.json'), 'utf8'),
    ) as { startSha: string; changeId: string };
    assert.equal(attempt.attemptId, 'first-cut');
    assert.equal(change.changeId, 'initial-production');
    assert.equal(attempt.startSha, change.startSha);
    assert.equal('snapshotSha' in attempt, false);

    const initSha = attempt.startSha;
    const initMessage = git(project.repoDir, ['log', '-1', '--format=%B', initSha], project.env);
    const attemptMessage = git(project.repoDir, ['log', '-1', '--format=%B', attemptSha], project.env);
    assert.match(attemptMessage, /VF-Attempt: first-cut/);
    assert.match(attemptMessage, /VF-Change: initial-production/);
    assert.match(attemptMessage, /OM-Revision: f8caaff1a75e4ebd231748890d311dd7bed89e41/);
    assert.match(initMessage, /Initialize project snapshot/);
    assert.equal(git(project.repoDir, ['merge-base', '--is-ancestor', initSha, attemptSha], project.env), '');
  });
});
