import assert from 'node:assert/strict';
import { access, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { removeTempDir, tempDir, testConfig } from '../browser/testing.ts';
import { WorkbookLockedError, type WorkbookIO } from '../contracts/index.ts';
import { workbookIO } from '../workbook/index.ts';
import { saveWorkbook, type SaverOptions } from './saving.ts';
import { result, stubRun, until } from './testing.ts';

/** The real writer, which throws as if Excel held the file while `locked`. */
function writer() {
  const state = { locked: false, writes: [] as number[] };
  const workbook: WorkbookIO = {
    ...workbookIO,
    async writeFilled(bytes, sheet, columns, results, output, out) {
      if (state.locked) throw new WorkbookLockedError(`${out} is open in another program`);
      await workbookIO.writeFilled(bytes, sheet, columns, results, output, out);
      state.writes.push([...results].length);
    },
  };
  return { state, workbook };
}

async function setup(t: TestContext, options: Partial<SaverOptions> & { saveEveryRows?: number } = {}) {
  const dir = await tempDir();
  const run = (options.run as Awaited<ReturnType<typeof stubRun>>) ?? (await stubRun(dir));
  const notices: (string | null)[] = [];
  const { state, workbook } = writer();
  const output = { ...testConfig(dir).output, save_every_rows: options.saveEveryRows ?? 3, save_every_s: 600 };
  const saver = saveWorkbook({
    run,
    workbook,
    output: () => output,
    notice: (text) => notices.push(text),
    warn: () => {},
    retryMs: 20,
    ...options,
  });
  t.after(async () => {
    await saver.close();
    await removeTempDir(dir);
  });
  const saved = async () => (await run.events()).filter((e) => e.t === 'workbook-saved').map((e) => e.rows);
  return { run, saver, state, notices, saved, file: path.join(run.runFolder, 'keywords.ranked.xlsx') };
}

test('saves every save_every_rows rows, and when the run comes to rest', async (t) => {
  const { run, saved, file } = await setup(t);
  run.engine.to('running');
  await run.finishRow(result(2));
  await run.finishRow(result(3));
  await assert.rejects(access(file), 'not yet');
  await run.finishRow(result(4));
  await until('the first save', async () => (await saved()).length === 1);
  await access(file);

  await run.finishRow(result(5));
  run.engine.to('paused');
  await until('the save on pause', async () => (await saved()).length === 2);
  // Nothing new: coming to rest again writes nothing.
  run.engine.to('stopped');
  run.engine.to('finished');
  assert.deepEqual(await saved(), [3, 4]);
});

test('a locked workbook is reported once, retried, and saved when it is free', async (t) => {
  const { run, state, notices, saved } = await setup(t, { saveEveryRows: 1 });
  state.locked = true;
  await run.finishRow(result(2));
  await until('the notice', () => notices.length === 1);
  assert.equal(notices[0], 'Close keywords.ranked.xlsx in Excel to let rankcheck save');
  await run.finishRow(result(3));
  await new Promise((resolve) => setTimeout(resolve, 100)); // several retries
  assert.equal((await run.events()).filter((e) => e.t === 'workbook-save-failed').length, 1);

  state.locked = false;
  await until('the retry', async () => (await saved()).length === 1);
  assert.deepEqual(await saved(), [2]);
  assert.deepEqual(notices.slice(1), [null]);
});

test('a resumed run is written at once, under the name the workbook first had', async (t) => {
  const dir = await tempDir();
  t.after(() => removeTempDir(dir));
  const run = await stubRun(dir, { results: [result(2), result(3, 'NOT_IN_TOP_20')] });
  await writeFile(path.join(run.runFolder, 'unrelated.txt'), '');
  const { saved, file } = await setup(t, { run: { ...run, fileName: 'renamed.xlsx' } as typeof run });
  await until('the save', async () => (await saved()).length === 1);
  await access(file);
});
