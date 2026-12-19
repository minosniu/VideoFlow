import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  formatMillionths,
  parseCurrencyAmountToMillionths,
  writeJsonDurable,
} from '../src/budget.js';

describe('budget arithmetic', () => {
  it('parses and formats millionths', () => {
    assert.equal(parseCurrencyAmountToMillionths('2.5'), 2_500_000);
    assert.equal(formatMillionths(2_500_000, 'USD'), '2.50 USD');
  });

  it('writes JSON durably', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-ledger-'));
    const file = path.join(dir, 'record.json');
    writeJsonDurable(file, { format: 1, projectId: 'sky-blue' });
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { projectId: string };
    assert.equal(parsed.projectId, 'sky-blue');
  });
});
