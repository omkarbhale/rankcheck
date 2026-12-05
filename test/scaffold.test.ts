// Sample test: proves the test runner executes TypeScript sources and that the contracts load at run time.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { ConfigError, rowKeyId, WorkbookLockedError } from '../src/contracts/index.ts';

test('rowKeyId joins sheet, row, keyword and domain', () => {
  const key = { sheet: 'Sheet1', row: 42, keyword: 'running shoes', domain: 'example.com' };
  assert.equal(rowKeyId(key), 'Sheet1\u000042\u0000running shoes\u0000example.com');
  assert.equal(rowKeyId({ ...key, domain: null }), 'Sheet1\u000042\u0000running shoes\u0000null');
});

test('ConfigError carries per-key messages', () => {
  const error = new ConfigError({ 'pacing.min_gap_s': 'must be a number' });
  assert.equal(error.name, 'ConfigError');
  assert.deepEqual(error.errors, { 'pacing.min_gap_s': 'must be a number' });
  assert.match(error.message, /pacing\.min_gap_s: must be a number/);
});

test('WorkbookLockedError carries the path and cause', () => {
  const cause = new Error('EBUSY');
  const error = new WorkbookLockedError('out.xlsx', { cause });
  assert.equal(error.name, 'WorkbookLockedError');
  assert.equal(error.path, 'out.xlsx');
  assert.equal(error.cause, cause);
});

test('main --version prints the version', () => {
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const out = execFileSync(process.execPath, [main, '--version'], { encoding: 'utf8' });
  assert.equal(out.trim(), `rankcheck ${pkg.version}`);
});
