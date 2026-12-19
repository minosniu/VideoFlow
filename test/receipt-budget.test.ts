import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { readLedger, readReservations } from '../src/state/store.js';
import { writeLockForTest } from '../src/state/lock.js';
import {
  initReadyProject,
  makeTempProject,
  vf,
  VF_ROOT,
} from './helpers/archive.js';

function receipt(
  projectId: string,
  runId: string,
  opId: string,
  extra: Record<string, unknown> = {},
) {
  return {
    format: 1,
    projectId,
    runId,
    opId,
    tool: extra.tool ?? 'tts',
    inputs: extra.inputs ?? [],
    outputs: extra.outputs ?? [],
    status: extra.status ?? 'started',
    provider: extra.provider ?? 'acme',
    cost: extra.cost ?? { status: 'known', amountMillionths: 0, currency: 'USD' },
  };
}

function authorizePaidBudget(project: ReturnType<typeof makeTempProject>, budgetUsd: number): void {
  const authPath = path.join(project.repoDir, 'videoflow/authorizations/auth-001.json');
  const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as {
    providers: string[];
    budgetUsd: number;
  };
  auth.providers = [...new Set([...auth.providers, 'acme'])];
  auth.budgetUsd = budgetUsd;
  fs.writeFileSync(authPath, `${JSON.stringify(auth, null, 2)}\n`);
}

async function writeReceipt(
  project: ReturnType<typeof makeTempProject>,
  name: string,
  body: Record<string, unknown>,
  phase: 'begin' | 'end',
) {
  const file = path.join(project.root, name);
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  return vf(project, [
    'receipt',
    phase,
    '--repo',
    project.repoDir,
    '--project',
    project.projectId,
    '--file',
    file,
    '--json',
  ]);
}

function receiptExists(project: ReturnType<typeof makeTempProject>, runId: string, opId: string): boolean {
  return fs.existsSync(path.join(project.repoDir, 'videoflow/receipts', runId, `${opId}.json`));
}

function spawnBegin(
  project: ReturnType<typeof makeTempProject>,
  file: string,
): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        path.join(VF_ROOT, 'dist', 'cli.js'),
        'receipt',
        'begin',
        '--repo',
        project.repoDir,
        '--project',
        project.projectId,
        '--file',
        file,
      ],
      {
        cwd: VF_ROOT,
        env: { ...project.env, VIDEOFLOW_HOME: project.homeDir },
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, stderr });
    });
  });
}

describe('receipt begin budget gate', () => {
  it('allows a begin that lands exactly on the authorized cap', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const began = await writeReceipt(
      project,
      'exact.json',
      receipt(project.projectId, 'assets-budget', 'exact-1', {
        cost: { status: 'known', amountMillionths: 1_000_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(began.exitCode, 0, began.stderr);
    assert.equal(receiptExists(project, 'assets-budget', 'exact-1'), true);
    assert.equal(readReservations(project.homeDir, project.projectId)[0]?.amountMillionths, 1_000_000);
  });

  it('refuses a begin that would exceed the cap and writes no receipt', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const first = await writeReceipt(
      project,
      'first.json',
      receipt(project.projectId, 'assets-budget', 'paid-1', {
        cost: { status: 'known', amountMillionths: 400_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(first.exitCode, 0, first.stderr);
    const over = await writeReceipt(
      project,
      'over.json',
      receipt(project.projectId, 'assets-budget', 'paid-2', {
        cost: { status: 'known', amountMillionths: 600_001, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(over.exitCode, 28);
    assert.match(over.stderr, /BUDGET_EXCEEDED/);
    assert.equal(receiptExists(project, 'assets-budget', 'paid-2'), false);
    assert.equal(readReservations(project.homeDir, project.projectId).length, 1);
  });

  it('refuses a paid begin with an unknown estimate and writes no receipt', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const unknown = await writeReceipt(
      project,
      'unknown.json',
      receipt(project.projectId, 'assets-budget', 'unknown-1', {
        cost: { status: 'unknown', currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(unknown.exitCode, 28);
    assert.match(unknown.stderr, /COST_UNKNOWN/);
    assert.equal(receiptExists(project, 'assets-budget', 'unknown-1'), false);
    assert.equal(readReservations(project.homeDir, project.projectId).length, 0);
  });

  it('refuses a new begin while a prior paid call is unsettled', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const ended = await writeReceipt(
      project,
      'timeout.json',
      receipt(project.projectId, 'assets-budget', 'timeout-1', {
        status: 'timeout',
        cost: { status: 'unsettled', currency: 'USD' },
      }),
      'end',
    );
    assert.equal(ended.exitCode, 0, ended.stderr);
    const blocked = await writeReceipt(
      project,
      'after-timeout.json',
      receipt(project.projectId, 'assets-budget', 'paid-after', {
        cost: { status: 'known', amountMillionths: 100_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(blocked.exitCode, 24);
    assert.match(blocked.stderr, /RECONCILIATION_REQUIRED/);
    assert.equal(receiptExists(project, 'assets-budget', 'paid-after'), false);
  });

  it('serializes concurrent begins so reservations cannot exceed the cap', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const leftFile = path.join(project.root, 'left.json');
    const rightFile = path.join(project.root, 'right.json');
    fs.writeFileSync(
      leftFile,
      `${JSON.stringify(
        receipt(project.projectId, 'assets-budget', 'conc-1', {
          cost: { status: 'known', amountMillionths: 600_000, currency: 'USD' },
        }),
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(
      rightFile,
      `${JSON.stringify(
        receipt(project.projectId, 'assets-budget', 'conc-2', {
          cost: { status: 'known', amountMillionths: 600_000, currency: 'USD' },
        }),
        null,
        2,
      )}\n`,
    );
    const [left, right] = await Promise.all([spawnBegin(project, leftFile), spawnBegin(project, rightFile)]);
    const codes = [left.exitCode, right.exitCode].sort();
    assert.equal(codes[0], 0);
    assert.equal([27, 28].includes(codes[1] ?? -1), true, `${left.stderr} | ${right.stderr}`);
    const reserved = readReservations(project.homeDir, project.projectId);
    assert.equal(reserved.length, 1);
    assert.equal(reserved[0]?.amountMillionths, 600_000);
    const written = ['conc-1', 'conc-2'].filter((opId) => receiptExists(project, 'assets-budget', opId));
    assert.equal(written.length, 1);
  });

  it('does not reserve twice when the same begin is retried', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const body = receipt(project.projectId, 'assets-budget', 'retry-1', {
      cost: { status: 'known', amountMillionths: 400_000, currency: 'USD' },
    });
    const first = await writeReceipt(project, 'retry-a.json', body, 'begin');
    const second = await writeReceipt(project, 'retry-b.json', body, 'begin');
    assert.equal(first.exitCode, 0, first.stderr);
    assert.equal(second.exitCode, 0, second.stderr);
    assert.equal((JSON.parse(second.stdout) as { reused?: boolean }).reused, true);
    const reserved = readReservations(project.homeDir, project.projectId);
    assert.equal(reserved.length, 1);
    assert.equal(reserved[0]?.amountMillionths, 400_000);
    assert.equal(readLedger(project.homeDir, project.projectId).entries.length, 1);
  });

  it('releases the reservation after settlement so the remaining budget can be used', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const began = await writeReceipt(
      project,
      'hold.json',
      receipt(project.projectId, 'assets-budget', 'hold-1', {
        cost: { status: 'known', amountMillionths: 400_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(began.exitCode, 0, began.stderr);
    const ended = await writeReceipt(
      project,
      'settle.json',
      receipt(project.projectId, 'assets-budget', 'hold-1', {
        status: 'succeeded',
        outputs: [{ path: 'assets/audio/voice_02.wav' }],
        cost: { status: 'known', amountMillionths: 400_000, currency: 'USD', transactionId: 'txn-hold' },
      }),
      'end',
    );
    assert.equal(ended.exitCode, 0, ended.stderr);
    assert.equal(readReservations(project.homeDir, project.projectId).length, 0);
    const next = await writeReceipt(
      project,
      'remain.json',
      receipt(project.projectId, 'assets-budget', 'hold-2', {
        cost: { status: 'known', amountMillionths: 600_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(next.exitCode, 0, next.stderr);
    assert.equal(readReservations(project.homeDir, project.projectId)[0]?.amountMillionths, 600_000);
  });

  it('counts settled spend so a later begin cannot reuse the cap', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const began = await writeReceipt(
      project,
      'spent.json',
      receipt(project.projectId, 'assets-budget', 'spent-1', {
        cost: { status: 'known', amountMillionths: 400_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(began.exitCode, 0, began.stderr);
    const ended = await writeReceipt(
      project,
      'spent-end.json',
      receipt(project.projectId, 'assets-budget', 'spent-1', {
        status: 'succeeded',
        outputs: [{ path: 'assets/audio/voice_02.wav' }],
        cost: { status: 'known', amountMillionths: 400_000, currency: 'USD', transactionId: 'txn-spent' },
      }),
      'end',
    );
    assert.equal(ended.exitCode, 0, ended.stderr);
    const over = await writeReceipt(
      project,
      'spent-over.json',
      receipt(project.projectId, 'assets-budget', 'spent-2', {
        cost: { status: 'known', amountMillionths: 600_001, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(over.exitCode, 28);
    assert.match(over.stderr, /BUDGET_EXCEEDED/);
    assert.equal(receiptExists(project, 'assets-budget', 'spent-2'), false);
  });

  it('refuses a negative paid estimate and writes no receipt', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const denied = await writeReceipt(
      project,
      'negative.json',
      receipt(project.projectId, 'assets-budget', 'neg-1', {
        cost: { status: 'known', amountMillionths: -1, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(denied.exitCode, 28);
    assert.match(denied.stderr, /COST_UNKNOWN/);
    assert.equal(receiptExists(project, 'assets-budget', 'neg-1'), false);
    assert.equal(readReservations(project.homeDir, project.projectId).length, 0);
  });

  it('refuses a retry that changes the started estimate and keeps the original reservation', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const first = await writeReceipt(
      project,
      'hold.json',
      receipt(project.projectId, 'assets-budget', 'hold-1', {
        cost: { status: 'known', amountMillionths: 800_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(first.exitCode, 0, first.stderr);
    const mismatch = await writeReceipt(
      project,
      'shrink.json',
      receipt(project.projectId, 'assets-budget', 'hold-1', {
        cost: { status: 'known', amountMillionths: 100_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(mismatch.exitCode, 28);
    assert.match(mismatch.stderr, /BUDGET_RETRY_MISMATCH/);
    assert.equal(readReservations(project.homeDir, project.projectId)[0]?.amountMillionths, 800_000);
  });

  it('refuses a negative settlement so later begins cannot reuse the cap', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const began = await writeReceipt(
      project,
      'fill.json',
      receipt(project.projectId, 'assets-budget', 'fill-1', {
        cost: { status: 'known', amountMillionths: 400_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(began.exitCode, 0, began.stderr);
    const negativeEnd = await writeReceipt(
      project,
      'neg-end.json',
      receipt(project.projectId, 'assets-budget', 'fill-1', {
        status: 'succeeded',
        outputs: [{ path: 'assets/audio/voice_02.wav' }],
        cost: { status: 'known', amountMillionths: -400_000, currency: 'USD' },
      }),
      'end',
    );
    assert.equal(negativeEnd.exitCode, 28);
    assert.match(negativeEnd.stderr, /COST_UNKNOWN/);
    assert.equal(readReservations(project.homeDir, project.projectId)[0]?.amountMillionths, 400_000);
  });

  it('keeps an unsettled paid call blocked when another run reuses the same opId', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const timeout = await writeReceipt(
      project,
      'run-a.json',
      receipt(project.projectId, 'run-a', 'shared-op', {
        status: 'timeout',
        cost: { status: 'unsettled', currency: 'USD' },
      }),
      'end',
    );
    assert.equal(timeout.exitCode, 0, timeout.stderr);
    const other = await writeReceipt(
      project,
      'run-b.json',
      receipt(project.projectId, 'run-b', 'shared-op', {
        status: 'succeeded',
        outputs: [{ path: 'assets/audio/voice_02.wav' }],
        cost: { status: 'known', amountMillionths: 0, currency: 'USD' },
      }),
      'end',
    );
    assert.equal(other.exitCode, 0, other.stderr);
    const blocked = await writeReceipt(
      project,
      'run-c.json',
      receipt(project.projectId, 'run-c', 'paid-1', {
        cost: { status: 'known', amountMillionths: 1_000_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(blocked.exitCode, 24);
    assert.match(blocked.stderr, /RECONCILIATION_REQUIRED/);
    assert.equal(receiptExists(project, 'run-c', 'paid-1'), false);
  });

  it('refuses a non-USD settlement and a known paid cost with no amount', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const began = await writeReceipt(
      project,
      'usd.json',
      receipt(project.projectId, 'assets-budget', 'fx-1', {
        cost: { status: 'known', amountMillionths: 1_000_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(began.exitCode, 0, began.stderr);
    const cny = await writeReceipt(
      project,
      'cny.json',
      receipt(project.projectId, 'assets-budget', 'fx-1', {
        status: 'succeeded',
        outputs: [{ path: 'assets/audio/voice_02.wav' }],
        cost: { status: 'known', amountMillionths: 1, currency: 'CNY' },
      }),
      'end',
    );
    assert.equal(cny.exitCode, 28);
    assert.match(cny.stderr, /BUDGET_CURRENCY/);
    const missingAmount = await writeReceipt(
      project,
      'missing-amount.json',
      receipt(project.projectId, 'assets-budget', 'fx-2', {
        status: 'succeeded',
        outputs: [{ path: 'assets/audio/voice_02.wav' }],
        cost: { status: 'known', currency: 'USD' },
      }),
      'end',
    );
    assert.equal(missingAmount.exitCode, 28);
    assert.match(missingAmount.stderr, /COST_UNKNOWN/);
  });

  it('refuses begin when --project does not match the receipt projectId', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const otherFile = path.join(project.root, 'mismatch.json');
    fs.writeFileSync(
      otherFile,
      `${JSON.stringify(
        receipt(project.projectId, 'assets-budget', 'paid-mismatch', {
          cost: { status: 'known', amountMillionths: 1_000_000, currency: 'USD' },
        }),
        null,
        2,
      )}\n`,
    );
    const mismatched = await vf(project, [
      'receipt',
      'begin',
      '--repo',
      project.repoDir,
      '--project',
      'other-id',
      '--file',
      otherFile,
    ]);
    assert.equal(mismatched.exitCode, 4);
    assert.match(mismatched.stderr, /does not match --project/);
    assert.equal(receiptExists(project, 'assets-budget', 'paid-mismatch'), false);
    assert.equal(readReservations(project.homeDir, project.projectId).length, 0);
  });

  it('refuses begin for another project id after an unsettled paid call in the same repo', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const timeout = await writeReceipt(
      project,
      'timeout-home.json',
      receipt(project.projectId, 'assets-budget', 'timeout-home', {
        status: 'timeout',
        cost: { status: 'unsettled', currency: 'USD' },
      }),
      'end',
    );
    assert.equal(timeout.exitCode, 0, timeout.stderr);
    const otherFile = path.join(project.root, 'other-project.json');
    fs.writeFileSync(
      otherFile,
      `${JSON.stringify(
        receipt('other-id', 'assets-budget', 'paid-other', {
          cost: { status: 'known', amountMillionths: 1_000_000, currency: 'USD' },
        }),
        null,
        2,
      )}\n`,
    );
    const otherBegin = await vf(project, [
      'receipt',
      'begin',
      '--repo',
      project.repoDir,
      '--project',
      'other-id',
      '--file',
      otherFile,
    ]);
    assert.equal(otherBegin.exitCode, 4);
    assert.match(otherBegin.stderr, /does not match authorization projectId/);
    assert.equal(receiptExists(project, 'assets-budget', 'paid-other'), false);
    const blocked = await writeReceipt(
      project,
      'after-other.json',
      receipt(project.projectId, 'assets-budget', 'paid-after-home', {
        cost: { status: 'known', amountMillionths: 1_000_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(blocked.exitCode, 24);
    assert.match(blocked.stderr, /RECONCILIATION_REQUIRED/);
    assert.equal(receiptExists(project, 'assets-budget', 'paid-after-home'), false);
  });

  it('refuses a later begin when a started paid receipt has no known amount', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const startedPath = path.join(project.repoDir, 'videoflow/receipts/assets-budget/orphan-1.json');
    fs.mkdirSync(path.dirname(startedPath), { recursive: true });
    fs.writeFileSync(
      startedPath,
      `${JSON.stringify(
        receipt(project.projectId, 'assets-budget', 'orphan-1', {
          cost: { status: 'known', currency: 'USD' },
        }),
        null,
        2,
      )}\n`,
    );
    const blocked = await writeReceipt(
      project,
      'after-orphan.json',
      receipt(project.projectId, 'assets-budget', 'paid-after-orphan', {
        cost: { status: 'known', amountMillionths: 1_000_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(blocked.exitCode, 28);
    assert.match(blocked.stderr, /COST_UNKNOWN/);
    assert.equal(receiptExists(project, 'assets-budget', 'paid-after-orphan'), false);
  });

  it('refuses concurrent begins that use another project id', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    const homeFile = path.join(project.root, 'home-conc.json');
    const otherFile = path.join(project.root, 'other-conc.json');
    fs.writeFileSync(
      homeFile,
      `${JSON.stringify(
        receipt(project.projectId, 'assets-budget', 'conc-home', {
          cost: { status: 'known', amountMillionths: 600_000, currency: 'USD' },
        }),
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(
      otherFile,
      `${JSON.stringify(
        receipt('other-id', 'assets-budget', 'conc-other', {
          cost: { status: 'known', amountMillionths: 600_000, currency: 'USD' },
        }),
        null,
        2,
      )}\n`,
    );
    const otherBegin = new Promise<{ exitCode: number; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          path.join(VF_ROOT, 'dist', 'cli.js'),
          'receipt',
          'begin',
          '--repo',
          project.repoDir,
          '--project',
          'other-id',
          '--file',
          otherFile,
        ],
        {
          cwd: VF_ROOT,
          env: { ...project.env, VIDEOFLOW_HOME: project.homeDir },
        },
      );
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({ exitCode: code ?? 1, stderr });
      });
    });
    const [home, other] = await Promise.all([spawnBegin(project, homeFile), otherBegin]);
    assert.equal(other.exitCode, 4, other.stderr);
    assert.equal(home.exitCode, 0, home.stderr);
    assert.equal(receiptExists(project, 'assets-budget', 'conc-other'), false);
    assert.equal(receiptExists(project, 'assets-budget', 'conc-home'), true);
    assert.equal(readReservations(project.homeDir, project.projectId).length, 1);
  });

  it('refuses begin while the write lock is held and writes no receipt', async () => {
    const project = makeTempProject();
    await initReadyProject(project);
    authorizePaidBudget(project, 1);
    writeLockForTest(project.homeDir, project.projectId, {
      pid: process.pid,
      token: 'held-for-test',
      owner: 'other-task',
      createdAt: new Date().toISOString(),
    });
    const blocked = await writeReceipt(
      project,
      'locked.json',
      receipt(project.projectId, 'assets-budget', 'locked-1', {
        cost: { status: 'known', amountMillionths: 100_000, currency: 'USD' },
      }),
      'begin',
    );
    assert.equal(blocked.exitCode, 27);
    assert.match(blocked.stderr, /LOCKED/);
    assert.equal(receiptExists(project, 'assets-budget', 'locked-1'), false);
  });
});
