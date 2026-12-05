// Pure functions over journal events: the run state, what is still to search, and carry-over between runs.
import { rowKeyId } from '../contracts/index.ts';
import type { CarryOver, FoldJournal, InputRow, RowResult } from '../contracts/index.ts';

/**
 * `latest` holds the last result of each finished row. `inProgress` holds rows that were started and have not
 * finished since, including ones a crash interrupted. `attempts` is the highest attempt number seen per row.
 */
export const foldJournal: FoldJournal = (events) => {
  let runId = '';
  const latest = new Map<string, RowResult>();
  const inProgress = new Set<string>();
  const attempts = new Map<string, number>();
  const countAttempt = (rowId: string, attempt: number) =>
    attempts.set(rowId, Math.max(attempt, attempts.get(rowId) ?? 0));

  for (const event of events) {
    if (event.t === 'run-created') {
      runId = event.runId;
    } else if (event.t === 'row-started') {
      inProgress.add(event.rowId);
      countAttempt(event.rowId, event.attempt);
    } else if (event.t === 'row-finished') {
      const rowId = rowKeyId(event.result.key);
      latest.set(rowId, event.result);
      inProgress.delete(rowId);
      countAttempt(rowId, event.result.attempt);
    }
  }
  return { runId, latest, inProgress, attempts };
};

/**
 * The rows still to be searched, in the order given: those with no result. A row that was started but never
 * finished is therefore redone. FAILED rows have a result; they run again only through the engine's retry.
 */
export const pendingRows = (rows: readonly InputRow[], results: ReadonlyMap<string, RowResult>): InputRow[] =>
  rows.filter((row) => !results.has(rowKeyId(row.key)));

/** The previous results that still apply to `rows`: those whose sheet, row number, keyword and domain all match. */
export const carryOver: CarryOver = (previous, rows) => {
  const kept = new Map<string, RowResult>();
  for (const row of rows) {
    const rowId = rowKeyId(row.key);
    const result = previous.latest.get(rowId);
    if (result) kept.set(rowId, result);
  }
  return kept;
};
