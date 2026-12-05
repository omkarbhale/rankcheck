import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { removeTempDir, tempDir } from '../browser/testing.ts';
import { appendHistory } from '../metrics/index.ts';
import { HISTORY_FILE, historyWriter, PENDING_FILE } from './history.ts';
import { result, sessionStarted, stubRun, type StubRun, until } from './testing.ts';

async function setup(t: TestContext) {
  const dir = await tempDir();
  t.after(() => removeTempDir(dir));
  const run = await stubRun(dir);
  const lines = async () =>
    (await readFile(path.join(dir, HISTORY_FILE), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  return { dir, run, lines };
}

/** A session of one row, as far as the engine's last status. */
async function session(dir: string, run: StubRun, id: string, row: number): Promise<void> {
  await run.journal.append(sessionStarted(dir, id));
  run.engine.to('running');
  await run.finishRow(result(row));
  await run.journal.append({ at: new Date().toISOString(), t: 'session-ended' });
  run.engine.to('finished');
}

test('each session that ends is one line; a start that failed adds none', async (t) => {
  const { dir, run, lines } = await setup(t);
  const history = historyWriter({ dir, warn: () => {} });
  history.watch(run);
  await session(dir, run, 's-1', 2);
  await history.idle();
  assert.equal((await lines()).length, 2, 'the header and one line');

  // The browser did not start: the phase ends without a session of its own.
  run.engine.to('running');
  run.engine.to('stopped');
  await history.idle();
  assert.equal((await lines()).length, 2);

  await session(dir, run, 's-2', 3);
  await history.close();
  assert.equal((await lines()).length, 3);
});

test('a locked history.csv is retried, and what is waiting survives a restart', async (t) => {
  const { dir, run, lines } = await setup(t);
  let locked = true;
  const append: typeof appendHistory = async (file, line) => {
    if (locked) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return appendHistory(file, line);
  };
  const warnings: string[] = [];
  const first = historyWriter({ dir, warn: (text) => warnings.push(text), append, retryMs: 20 });
  first.watch(run);
  await session(dir, run, 's-1', 2);
  await first.idle();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await first.close();
  assert.equal((await lines()).length, 0);
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.ok((await readFile(path.join(dir, PENDING_FILE), 'utf8')).includes('\n'));

  const second = historyWriter({ dir, warn: () => {}, append, retryMs: 20 });
  await second.idle();
  locked = false;
  await until('the retry', async () => (await lines()).length === 2);
  await second.close();
  await assert.rejects(readFile(path.join(dir, PENDING_FILE)), { code: 'ENOENT' });
});
