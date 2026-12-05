import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { JournalEvent } from '../contracts/index.ts';
import { appendHistory, historyLine } from './history.ts';
import * as j from './testing.ts';

const journal: JournalEvent[] = [
  j.sessionStarted(0, j.config(5, 9)),
  j.load(10, 2),
  j.finished(11, 2),
  j.sessionEnded(60),
  j.sessionStarted(3600),
  j.load(3610, 3, { kind: 'captcha' }),
  j.policy(3611, { s: 'stopped', reason: 'storm', resumeNotBeforeMs: j.ms(7200) }),
  j.finished(3612, 3, 'FAILED', { failure: 'storm-stop' }),
  j.load(3630, 4),
  j.finished(3631, 4),
  j.load(3650, 5),
  j.finished(3651, 5, 'NOT_IN_TOP_20'),
  j.finished(3652, 6, 'SKIPPED'),
  j.runState(3720, 'stopped'),
  j.sessionEnded(3720),
];

const expected = {
  start: '2026-12-05T10:00:00.000Z',
  end: '2026-12-05T10:02:00.000Z',
  rows: 4,
  page_loads: 3,
  captchas: 1,
  captchas_per_100: 33.33,
  rows_per_min: 1.5,
  storms: 1,
  min_gap_s: 12,
  max_gap_s: 30,
  break_every_min: 40,
  break_every_max: 80,
  break_min_s: 120,
  break_max_s: 360,
  tabs: 1,
  backoff_factor: 1.5,
  backoff_searches: 30,
};

/** Reads CSV the way Excel does: quoted fields may hold commas, quotes and newlines. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  for (const match of text.matchAll(/("(?:[^"]|"")*"|[^",\r\n]*)(,|\r\n|\n|$)/g)) {
    if (match.index === text.length) break;
    const [, field, end] = match;
    row.push(field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field);
    if (end !== ',') {
      rows.push(row);
      row = [];
    }
  }
  return rows;
}

async function folder(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'rankcheck-history-'));
  t.after(async () => {
    for (const name of await readdir(dir)) await rm(join(dir, name));
    await rmdir(dir);
  });
  return dir;
}

test('the line describes the last session', () => {
  assert.deepEqual(historyLine(journal), expected);
  assert.deepEqual(Object.keys(historyLine(journal)), Object.keys(expected));
});

test('the first session keeps its own figures and settings', () => {
  const line = historyLine(journal.slice(0, 4));
  assert.equal(line.rows, 1);
  assert.equal(line.storms, 0);
  assert.equal(line.min_gap_s, 5);
  assert.equal(line.rows_per_min, 1);
});

test('without a session there is no line, and nothing is written', async (t) => {
  const dir = await folder(t);
  assert.deepEqual(historyLine([]), {});
  assert.equal(await appendHistory(join(dir, 'history.csv'), historyLine([])), null);
  assert.deepEqual(await readdir(dir), []);
});

test('lines are appended under one header and parse back into the same columns', async (t) => {
  const dir = await folder(t);
  const file = join(dir, 'history.csv');
  assert.equal(await appendHistory(file, historyLine(journal)), file);
  await appendHistory(file, historyLine(journal));

  const rows = parseCsv(await readFile(file, 'utf8'));
  const values = Object.values(expected).map(String);
  assert.deepEqual(rows, [Object.keys(expected), values, values]);
});

test('commas, quotes and newlines are quoted', async (t) => {
  const file = join(await folder(t), 'history.csv');
  await appendHistory(file, { 'a,b': 'say "x"', c: 'two\nlines', d: 3 });
  assert.deepEqual(parseCsv(await readFile(file, 'utf8')), [
    ['a,b', 'c', 'd'],
    ['say "x"', 'two\nlines', '3'],
  ]);
});

test('a changed header starts history-<n>.csv and leaves the old file alone', async (t) => {
  const dir = await folder(t);
  const file = join(dir, 'history.csv');
  await appendHistory(file, { a: 1 });
  assert.equal(await appendHistory(file, { a: 2, b: 3 }), join(dir, 'history-2.csv'));
  assert.equal(await appendHistory(file, { a: 4, b: 5 }), join(dir, 'history-2.csv'));
  assert.equal(await appendHistory(file, { c: 6 }), join(dir, 'history-3.csv'));

  assert.equal(await readFile(file, 'utf8'), 'a\r\n1\r\n');
  assert.equal(await readFile(join(dir, 'history-2.csv'), 'utf8'), 'a,b\r\n2,3\r\n4,5\r\n');
  assert.equal(await readFile(join(dir, 'history-3.csv'), 'utf8'), 'c\r\n6\r\n');
});

test('a file saved by Excel or left without a final newline is still appended to', async (t) => {
  const file = join(await folder(t), 'history.csv');
  await writeFile(file, '﻿a,b\r\n1,2');
  await appendHistory(file, { a: 3, b: 4 });
  assert.equal(await readFile(file, 'utf8'), '﻿a,b\r\n1,2\r\n3,4\r\n');
});

test('an empty history file gets the header, and a missing folder is made', async (t) => {
  const dir = await folder(t);
  const file = join(dir, 'history.csv');
  await writeFile(file, '');
  await appendHistory(file, { a: 1 });
  assert.equal(await readFile(file, 'utf8'), 'a\r\n1\r\n');

  const nested = join(dir, 'new', 'history.csv');
  await appendHistory(nested, { a: 1 });
  assert.equal(await readFile(nested, 'utf8'), 'a\r\n1\r\n');
  await rm(nested);
  await rmdir(join(dir, 'new'));
});
