import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

describe('integration docs (OpenMontage & Multica)', () => {
  it('moved integration docs only reference existing server routes (excluding Multica routes)', () => {
    const serverSrc = fs.readFileSync('src/service/server.ts', 'utf8');
    const integrationFiles = [
      'skills/videoflow/integrations/multica/setup.md',
      'skills/videoflow/integrations/openmontage/cold-start.md',
      'skills/videoflow/integrations/openmontage/prompt-routing.md',
    ];
    const multicaRouteExclusions = ['/api/tasks/', '/api/attachments/'];
    for (const f of integrationFiles) {
      const text = fs.readFileSync(f, 'utf8');
      const routes = text.match(/\/api\/[a-z0-9/_-]+/g) || [];
      for (const route of routes) {
        if (multicaRouteExclusions.some((prefix) => route.startsWith(prefix))) continue;
        assert.ok(serverSrc.includes(route), `Route ${route} in ${f} not found in src/service/server.ts`);
      }
    }
  });

  it('multica setup doc includes required environment and skill import commands', () => {
    const multicaSetup = fs.readFileSync('skills/videoflow/integrations/multica/setup.md', 'utf8');
    assert.ok(multicaSetup.includes('url = "http://localhost:$MULTICA_PORT"'));
    assert.ok(multicaSetup.includes('ttl = "24h"'));
    assert.equal(multicaSetup.includes('ttl = "1h"'), false);
    assert.ok(multicaSetup.includes('multica skill import'), 'setup.md must include multica skill import');
    assert.ok(multicaSetup.includes('agent skills add'), 'setup.md must include agent skills add');
  });

  it('acceptance template keeps T1-T8 (T4a/T4b) and C1-C6 rows', () => {
    const tpl = fs.readFileSync('skills/videoflow/integrations/acceptance-template.md', 'utf8');
    for (const id of ['T1', 'T2', 'T3', 'T4a', 'T4b', 'T5', 'T6', 'T7', 'T8']) {
      const row = tpl.split('\n').find((line) => line.startsWith(`| ${id} |`));
      assert.ok(row, `acceptance-template.md missing row ${id}`);
      assert.ok(row.trimEnd().endsWith('| 通过 |'), `row ${id} must end with | 通过 |`);
    }
    for (let i = 1; i <= 6; i++) {
      const row = tpl.split('\n').find((line) => line.startsWith(`| C${i} |`));
      assert.ok(row, `acceptance-template.md missing row C${i}`);
      assert.ok(row.trimEnd().endsWith('| 未执行 |'), `row C${i} must end with | 未执行 |`);
    }
  });

  it('cold-start guide keeps health disclaimer', () => {
    const guide = fs.readFileSync('docs/guides/multica-openmontage-cold-start.md', 'utf8');
    assert.ok(guide.includes('本片仅供健康科普，具体康复时机与方案请遵从神经科及康复医学科医师评估'));
  });

  it('skill docs enforce Snyk security guardrails (E004, W007, W011, W012, W013)', () => {
    const routing = fs.readFileSync('skills/videoflow/integrations/openmontage/prompt-routing.md', 'utf8');
    assert.equal(routing.includes('或任何修改意见均归为对应'), false, 'E004: modification comments must not auto-continue past edit gate');
    assert.ok(routing.includes('重新停在 `edit` 闸门'), 'E004: modification feedback must pause at edit gate for re-confirmation');
    assert.ok(routing.includes('信任边界与来源校验'), 'W011: prompt-routing must define trust boundary for external issue comments');
    assert.ok(routing.includes('不可信用户输入'), 'W011: prompt-routing must treat external comments as untrusted input');

    const apiWalkthrough = fs.readFileSync('skills/videoflow/references/api-walkthrough.md', 'utf8');
    assert.equal(apiWalkthrough.includes('"token": "<VF_ACCESS_TOKEN>"'), false, 'W007: api-walkthrough must not instruct sending VF_ACCESS_TOKEN in request body');
    assert.equal(apiWalkthrough.includes('Authorization: Bearer'), false, 'W007: api-walkthrough must not instruct sending Authorization: Bearer header');
    assert.ok(apiWalkthrough.includes('严禁读取、打印或在 HTTP 请求体、请求头、命令行或日志中传递 `VF_ACCESS_TOKEN`'), 'W007: api-walkthrough must prohibit agent token handling');
  });
});
