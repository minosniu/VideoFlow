import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  nativeSchemaPath,
  validateJsonAgainstSchema,
} from '../src/openmontage.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');

describe('native OpenMontage schemas', () => {
  it('refuses schema paths outside $OPENMONTAGE_DIR/schemas', () => {
    const om = fs.mkdtempSync(path.join(REPO_ROOT, '..', 'om-native-'));
    fs.mkdirSync(path.join(om, 'schemas/artifacts'), { recursive: true });
    assert.throws(() => nativeSchemaPath(om, 'artifacts/decision_log.schema.json'));
  });

  it('validates against native schemas when OPENMONTAGE_DIR is a real checkout', (t) => {
    const omDir = process.env.OPENMONTAGE_DIR;
    if (!omDir || !fs.existsSync(path.join(omDir, 'schemas/artifacts/decision_log.schema.json'))) {
      t.skip('OPENMONTAGE_DIR with native schemas is not configured');
      return;
    }
    const pythonBin = path.join(omDir, '.venv/bin/python');
    if (!fs.existsSync(pythonBin)) {
      t.skip('OpenMontage venv python is missing');
      return;
    }
    const schema = nativeSchemaPath(omDir, 'schemas/artifacts/decision_log.schema.json');
    assert.equal(schema.startsWith(fs.realpathSync(omDir)), true);
    const result = validateJsonAgainstSchema(
      omDir,
      pythonBin,
      'schemas/artifacts/decision_log.schema.json',
      path.join(REPO_ROOT, 'package.json'),
      process.env,
    );
    assert.equal(result.valid, false);
  });
});
