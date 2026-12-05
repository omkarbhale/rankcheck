import assert from 'node:assert/strict';
import test from 'node:test';
import { rowKeyId } from '../contracts/index.ts';
import type { JournalEvent, RowStatus } from '../contracts/index.ts';
import { carryOver, foldJournal, pendingRows } from './fold.ts';
import { AT, finished, result, row, started } from './testing.ts';

const id = (n: number) => rowKeyId(row(n).key);

const created: JournalEvent = {
  at: AT,
  t: 'run-created',
  runId: 'keywords-2026-12-05-0930',
  input: { fileName: 'keywords.xlsx', sha256: 'ab', sheet: 'Sheet1' },
  columns: { keyword: 'A', url: 'B', ranking: 'C', headerRow: 1 },
  appVersion: '0.1.0',
};

test('an empty stream folds to an empty state', () => {
  assert.deepEqual(foldJournal([]), { runId: '', latest: new Map(), inProgress: new Set(), attempts: new Map() });
});

test('yields the latest result per row, the rows in progress and the attempt counts', () => {
  const state = foldJournal([
    created,
    { at: AT, t: 'run-state', state: 'running', by: 'user' },
    started(row(2)),
    started(row(3)),
    finished(row(2), 'FAILED'),
    finished(row(3), 'FOUND'),
    started(row(4)),
    started(row(2), 2),
    finished(row(2), 'NOT_IN_TOP_20', 2),
    finished(row(5), 'SKIPPED'), // skipped rows are finished without being started
    { at: AT, t: 'session-ended' },
  ]);

  assert.equal(state.runId, 'keywords-2026-12-05-0930');
  assert.deepEqual(
    [...state.latest].map(([key, r]) => [key, r.status, r.attempt]),
    [
      [id(2), 'NOT_IN_TOP_20', 2],
      [id(3), 'FOUND', 1],
      [id(5), 'SKIPPED', 1],
    ],
  );
  assert.deepEqual([...state.inProgress], [id(4)]);
  assert.deepEqual(
    state.attempts,
    new Map([
      [id(2), 2],
      [id(3), 1],
      [id(4), 1],
      [id(5), 1],
    ]),
  );
});

test('a retry interrupted by a crash keeps the earlier result and counts the attempt', () => {
  const state = foldJournal([started(row(2)), finished(row(2), 'FAILED'), started(row(2), 2)]);
  assert.equal(state.latest.get(id(2))?.status, 'FAILED');
  assert.ok(state.inProgress.has(id(2)));
  assert.equal(state.attempts.get(id(2)), 2);
});

test('resume never returns a FOUND or NOT_IN_TOP_20 row as pending', () => {
  const statuses: RowStatus[] = ['FOUND', 'NOT_IN_TOP_20', 'FAILED', 'SKIPPED'];
  const rows = Array.from({ length: 40 }, (_, i) => row(i + 2));
  const events: JournalEvent[] = [];
  rows.slice(0, 30).forEach((r, i) => events.push(started(r), finished(r, statuses[i % 4]!)));
  events.push(started(rows[30]!)); // interrupted
  // Even a finished row that was somehow started again is not searched again.
  events.push(started(rows[0]!, 2), started(rows[1]!, 2));

  const state = foldJournal(events);
  const pending = pendingRows(rows, state.latest);

  assert.deepEqual(pending, rows.slice(30)); // the interrupted row is redone, in sheet order
  for (const r of pending) {
    const status = state.latest.get(rowKeyId(r.key))?.status;
    assert.ok(status !== 'FOUND' && status !== 'NOT_IN_TOP_20');
  }
});

test('carry-over with an edited sheet keeps exactly the unchanged rows', () => {
  const before = [row(2, 'alpha'), row(3, 'bravo'), row(4, 'charlie'), row(5, 'delta'), row(6, 'echo'), row(7, 'golf')];
  const previous = foldJournal([created, ...before.map((r) => finished(r, 'FOUND')), started(row(8, 'hotel'))]);

  const edited = [
    row(2, 'alpha'), // unchanged
    row(3, 'bravo, reworded'), // keyword changed
    row(4, 'charlie', 'other.example'), // domain changed
    row(5, 'delta'), // unchanged
    row(6, 'foxtrot'), // row inserted here...
    row(7, 'echo'), // ...so these two moved down and are different rows
    row(8, 'golf'),
    { ...row(9, 'alpha'), key: { sheet: 'Sheet2', row: 2, keyword: 'alpha', domain: 'example.com' } }, // other sheet
    row(10, 'hotel'), // never finished
  ];
  const kept = carryOver(previous, edited);

  assert.deepEqual(kept, new Map([before[0]!, before[3]!].map((r) => [rowKeyId(r.key), result(r, 'FOUND')] as const)));
  assert.deepEqual(pendingRows(edited, kept), [edited[1], edited[2], ...edited.slice(4)]);
});
