import assert from 'node:assert/strict';
import { appendFile, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { rowKeyId } from '../contracts/index.ts';
import type { Journal, JournalEvent } from '../contracts/index.ts';
import { foldJournal, pendingRows } from './fold.ts';
import { JOURNAL_FILE, openJournal } from './journal.ts';
import { AT, finished, row, started, tempDir } from './testing.ts';

const readEvents = async (journal: Journal): Promise<JournalEvent[]> => {
  const events: JournalEvent[] = [];
  for await (const event of journal.readAll()) events.push(event);
  return events;
};

const paused: JournalEvent = { at: AT, t: 'run-state', state: 'paused', by: 'user' };

test('appends one JSON object per line and reads them back', async (t) => {
  const dir = await tempDir(t);
  const journal = openJournal(dir);
  const events = [started(row(2, 'line\nbreak')), finished(row(2, 'line\nbreak'), 'FOUND'), paused];
  for (const event of events) await journal.append(event);

  const lines = (await readFile(path.join(dir, JOURNAL_FILE), 'utf8')).split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[3], '');
  assert.deepEqual(await readEvents(journal), events);
  assert.deepEqual(await readEvents(openJournal(dir)), events);
});

test('a journal that was never written reads as empty', async (t) => {
  assert.deepEqual(await readEvents(openJournal(await tempDir(t))), []);
});

test('concurrent appends keep call order, and readAll waits for them', async (t) => {
  const journal = openJournal(await tempDir(t));
  const events = Array.from({ length: 50 }, (_, i) => finished(row(i + 2, 'k'.repeat(5000)), 'FOUND'));
  const appends = events.map((event) => journal.append(event));
  assert.deepEqual(await readEvents(journal), events);
  await Promise.all(appends);
});

test('fsyncs after row-finished and run-state events only', async (t) => {
  const dir = await tempDir(t);
  const probe = await open(path.join(dir, 'probe'), 'w');
  const sync = t.mock.method(Object.getPrototypeOf(probe), 'sync');
  await probe.close();
  const journal = openJournal(dir);

  await journal.append(started(row(2)));
  await journal.append({ at: AT, t: 'session-ended' });
  assert.equal(sync.mock.callCount(), 0);
  await journal.append(finished(row(2), 'FOUND'));
  assert.equal(sync.mock.callCount(), 1);
  await journal.append(paused);
  assert.equal(sync.mock.callCount(), 2);
});

test('a failed append rejects and does not block later ones', async (t) => {
  const dir = await tempDir(t);
  const journal = openJournal(path.join(dir, 'missing'));
  await assert.rejects(journal.append(paused), { code: 'ENOENT' });
  await assert.rejects(journal.append(paused), { code: 'ENOENT' });
  assert.deepEqual(await readEvents(journal), []);
});

test('ignores a truncated last line with a warning, and cuts it off before appending', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, JOURNAL_FILE);
  await openJournal(dir).append(started(row(2)));
  // With and without a newline after the fragment; NUL bytes are what NTFS can leave after a power cut.
  for (const tail of ['{"at":"2026-12-05T09:3', '\0\0\0\0', '{"at":\n']) {
    await writeFile(file, `${JSON.stringify(started(row(2)))}\n${tail}`);
    const warnings: string[] = [];
    const journal = openJournal(dir, { onWarning: (message) => warnings.push(message) });

    assert.deepEqual(await readEvents(journal), [started(row(2))]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /truncated last line/);

    await journal.append(paused);
    assert.deepEqual(await readEvents(journal), [started(row(2)), paused]);
    assert.equal(warnings.length, 2);
  }
});

test('keeps a complete last event that lost only its newline', async (t) => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, JOURNAL_FILE), JSON.stringify(started(row(2))));
  const warnings: string[] = [];
  const journal = openJournal(dir, { onWarning: (message) => warnings.push(message) });
  await journal.append(paused);
  assert.deepEqual(await readEvents(journal), [started(row(2)), paused]);
  assert.deepEqual(warnings, []);
});

test('an unreadable line before the end is an error, not silently dropped', async (t) => {
  const dir = await tempDir(t);
  await appendFile(path.join(dir, JOURNAL_FILE), `garbage\n${JSON.stringify(paused)}\n`);
  await assert.rejects(readEvents(openJournal(dir)), /line 1 is not a journal event/);
});

test('kill safety: truncated at any offset, the journal still folds and can be continued', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, JOURNAL_FILE);
  const rows = Array.from({ length: 12 }, (_, i) => row(i + 2, `schlüssel ☕ ${i}`)); // multi-byte characters
  const events: JournalEvent[] = rows.flatMap((r, i) => [
    started(r),
    finished(r, i % 3 === 0 ? 'NOT_IN_TOP_20' : 'FOUND'),
  ]);
  const writer = openJournal(dir);
  for (const event of events) await writer.append(event);
  const full = await readFile(file);

  // A seeded generator, so a failing offset can be reproduced.
  let seed = 20261205;
  const random = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
  const offsets = [0, 1, full.length - 1, full.length, ...Array.from({ length: 200 }, () => random(full.length))];

  for (const offset of offsets) {
    await writeFile(file, full.subarray(0, offset));
    const journal = openJournal(dir, { onWarning: () => {} });
    const survived = await readEvents(journal);
    assert.deepEqual(survived, events.slice(0, survived.length), `offset ${offset}`);

    // Every line that was written in full survives.
    const completeLines = full.subarray(0, offset).filter((byte) => byte === 0x0a).length;
    assert.ok(survived.length === completeLines || survived.length === completeLines + 1, `offset ${offset}`);

    const state = foldJournal(survived);
    const pending = new Set(pendingRows(rows, state.latest).map((r) => rowKeyId(r.key)));
    assert.equal(pending.size, rows.length - state.latest.size, `offset ${offset}`);
    for (const id of state.latest.keys()) assert.ok(!pending.has(id), `offset ${offset}`);

    await journal.append(paused);
    assert.deepEqual(await readEvents(journal), [...survived, paused], `offset ${offset}`);
  }
});
