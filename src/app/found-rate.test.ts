import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { removeTempDir, tempDir } from '../browser/testing.ts';
import { FOUND_RATE_NOTICE, previousFoundRate, watchFoundRate, WINDOW } from './found-rate.ts';
import { result, sessionStarted, stubRun } from './testing.ts';

const EARLIER = '2026-01-01T10:00:00.000Z';

/** `found` of `total` rows FOUND, the others not in the top 20. */
const rows = (total: number, found: number) =>
  Array.from({ length: total }, (_, i) => result(i + 2, i < found ? 'FOUND' : 'NOT_IN_TOP_20'));

async function folder(t: TestContext): Promise<string> {
  const dir = await tempDir();
  t.after(() => removeTempDir(dir));
  return dir;
}

test('the previous run is the newest earlier one of this sheet with enough searched rows', async (t) => {
  const dir = await folder(t);
  await stubRun(dir, { createdAt: EARLIER, results: rows(60, 48) });
  // Newer, but too small, another workbook, or newer than the current run.
  await stubRun(dir, { createdAt: '2026-01-02T10:00:00.000Z', results: rows(WINDOW - 1, 0) });
  await stubRun(dir, {
    createdAt: '2026-01-03T10:00:00.000Z',
    sha256: 'b'.repeat(64),
    fileName: 'other.xlsx',
    results: rows(60, 0),
  });
  const current = await stubRun(dir, { createdAt: '2026-01-04T10:00:00.000Z' });
  await stubRun(dir, { createdAt: '2026-01-05T10:00:00.000Z', results: rows(60, 0) });
  assert.equal(await previousFoundRate(current, dir, () => {}), 0.8);
});

test('warns when the last 50 rows are found less than half as often, and takes it back', async (t) => {
  const dir = await folder(t);
  await stubRun(dir, { createdAt: EARLIER, results: rows(60, 48) }); // 80 %
  const run = await stubRun(dir);
  // Carried over: finished before any session, so not part of this run's rate.
  for (const row of rows(WINDOW, 0)) await run.finishRow(row);
  await run.journal.append(sessionStarted(dir, 's-1'));

  const notices: (string | null)[] = [];
  const warnings: string[] = [];
  const off = await watchFoundRate({
    run,
    outputDir: dir,
    notice: (text) => notices.push(text),
    warn: (text) => warnings.push(text),
  });
  const finish = async (count: number, status: 'FOUND' | 'NOT_IN_TOP_20' | 'FAILED', from: number) => {
    for (let i = 0; i < count; i++) await run.finishRow(result(from + i, status));
  };
  await finish(WINDOW - 1, 'NOT_IN_TOP_20', 100);
  await finish(5, 'FAILED', 200); // not searched
  assert.deepEqual(notices, [], 'the window is not full yet');
  await finish(1, 'NOT_IN_TOP_20', 300);
  assert.deepEqual(notices, [FOUND_RATE_NOTICE]);
  assert.match(warnings[0]!, /0 %.*80 %/);

  await finish(19, 'FOUND', 400); // 38 %, still under half of 80 %
  assert.equal(notices.length, 1);
  await finish(1, 'FOUND', 500); // 40 %
  assert.deepEqual(notices, [FOUND_RATE_NOTICE, null]);
  off();
});

test('a run with no earlier one to compare with says nothing', async (t) => {
  const dir = await folder(t);
  const run = await stubRun(dir);
  const notices: (string | null)[] = [];
  await watchFoundRate({ run, outputDir: dir, notice: (text) => notices.push(text), warn: assert.fail });
  for (const row of rows(60, 0)) await run.finishRow(row);
  assert.deepEqual(notices, []);
});
