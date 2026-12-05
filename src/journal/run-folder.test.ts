import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { Config } from '../contracts/index.ts';
import { createRunFolder, findRunsByInputHash, listRuns, readRunInfo, writeRunInfo } from './run-folder.ts';
import type { RunInfo } from './run-folder.ts';
import { tempDir } from './testing.ts';

const NOW = new Date(2026, 11, 5, 9, 30); // local time

const info = (runId: string, sha256: string, createdAt: string): RunInfo => ({
  runId,
  createdAt,
  input: { fileName: 'keywords.xlsx', sha256, sheet: 'Sheet1' },
  columns: { keyword: 'A', url: 'B', ranking: null, headerRow: 1 },
  appVersion: '0.1.0',
  config: { google: { domain: 'www.google.com' } } as Config, // the helpers store it without looking inside
});

test('names run folders <stem>-<yyyy-mm-dd-hhmm>, adding -2 and -3 when taken', async (t) => {
  const outputDir = path.join(await tempDir(t), 'not yet', 'there');
  const runs = [];
  for (let i = 0; i < 3; i++) runs.push(await createRunFolder(outputDir, 'keywords-dec.xlsx', NOW));

  assert.deepEqual(
    runs.map((run) => run.runId),
    ['keywords-dec-2026-12-05-0930', 'keywords-dec-2026-12-05-0930-2', 'keywords-dec-2026-12-05-0930-3'],
  );
  assert.equal(runs[0]!.folder, path.join(outputDir, runs[0]!.runId));
  assert.deepEqual((await readdir(runs[0]!.folder)).sort(), ['input', 'screenshots']);
});

test('concurrent creation never hands out the same folder twice', async (t) => {
  const outputDir = await tempDir(t);
  const runs = await Promise.all(Array.from({ length: 5 }, () => createRunFolder(outputDir, 'k.xlsx', NOW)));
  assert.equal(new Set(runs.map((run) => run.folder)).size, 5);
});

test('the folder name stays inside the output directory and is valid on Windows', async (t) => {
  const outputDir = await tempDir(t);
  const nameFor = async (fileName: string) => (await createRunFolder(outputDir, fileName, NOW)).runId;

  assert.equal(await nameFor('..\\..\\evil.xlsx'), 'evil-2026-12-05-0930');
  assert.equal(await nameFor('../a:b?c.xlsm'), 'a_b_c-2026-12-05-0930');
  assert.equal(await nameFor('..'), 'run-2026-12-05-0930');
  assert.equal(await nameFor(''), 'run-2026-12-05-0930-2');
  assert.equal(await nameFor(`${'x'.repeat(300)}.xlsx`), `${'x'.repeat(80)}-2026-12-05-0930`);
  assert.equal(await nameFor('Schlüssel Liste.xlsx'), 'Schlüssel Liste-2026-12-05-0930');
  // Not a drive letter to be dropped. Only Windows' own path rules would, so this bites on Windows.
  assert.equal(await nameFor('q:sales.xlsx'), 'q_sales-2026-12-05-0930');
});

test('run.json round-trips and can be rewritten', async (t) => {
  const { folder, runId } = await createRunFolder(await tempDir(t), 'k.xlsx', NOW);
  await writeRunInfo(folder, info(runId, 'aa', '2026-12-05T09:30:00.000Z'));
  const second = info(runId, 'bb', '2026-12-05T09:30:00.000Z');
  await writeRunInfo(folder, second);

  assert.deepEqual(await readRunInfo(folder), second);
  assert.deepEqual((await readdir(folder)).sort(), ['input', 'run.json', 'screenshots']);
});

test('findRunsByInputHash returns matching runs, newest first', async (t) => {
  const outputDir = await tempDir(t);
  const add = async (sha256: string, createdAt: string) => {
    const { folder, runId } = await createRunFolder(outputDir, 'k.xlsx', NOW);
    await writeRunInfo(folder, info(runId, sha256, createdAt));
    return runId;
  };
  const older = await add('aa', '2026-12-04T10:00:00.000Z');
  const other = await add('bb', '2026-12-05T10:00:00.000Z');
  const newer = await add('aa', '2026-12-05T09:00:00.000Z');

  // Things in the output directory that are not runs, and a damaged one.
  await mkdir(path.join(outputDir, 'someone elses folder'));
  await writeFile(path.join(outputDir, 'notes.txt'), 'hello');
  for (const [name, content] of [
    ['broken', '{"runId":'],
    ['foreign', '{"name":"x"}'],
  ] as const) {
    await mkdir(path.join(outputDir, name));
    await writeFile(path.join(outputDir, name, 'run.json'), content);
  }

  const warnings: string[] = [];
  const found = await findRunsByInputHash(outputDir, 'aa', (message) => warnings.push(message));
  assert.deepEqual(
    found.map((run) => run.info.runId),
    [newer, older],
  );
  assert.equal(found[0]!.folder, path.join(outputDir, newer));
  assert.equal(warnings.length, 2);
  assert.deepEqual(
    (await listRuns(outputDir, () => {})).map((run) => run.info.runId),
    [other, newer, older],
  );
});

test('a missing output directory holds no runs', async (t) => {
  assert.deepEqual(await findRunsByInputHash(path.join(await tempDir(t), 'nothing'), 'aa'), []);
});
