// Builders shared by the journal tests.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { rowKeyId } from '../contracts/index.ts';
import type { InputRow, JournalEvent, RowResult, RowStatus } from '../contracts/index.ts';

export const AT = '2026-12-05T09:30:00.000Z';

export const row = (n: number, keyword = `keyword ${n}`, domain: string | null = 'example.com'): InputRow => ({
  key: { sheet: 'Sheet1', row: n, keyword, domain },
  url: domain === null ? '' : `https://${domain}/`,
  existingRanking: null,
});

export const result = (input: InputRow, status: RowStatus, attempt = 1): RowResult => ({
  key: input.key,
  status,
  rank: status === 'FOUND' ? 4 : null,
  rankSource: status === 'FOUND' ? 'extension' : null,
  match: null,
  pages: [],
  checkedAt: AT,
  attempt,
  ...(status === 'FAILED' ? { failure: 'navigation-error' as const } : {}),
  notes: [],
});

export const started = (input: InputRow, attempt = 1): JournalEvent => ({
  at: AT,
  t: 'row-started',
  rowId: rowKeyId(input.key),
  attempt,
});

export const finished = (input: InputRow, status: RowStatus, attempt = 1): JournalEvent => ({
  at: AT,
  t: 'row-finished',
  result: result(input, status, attempt),
});

/** An empty temporary directory, removed when the test ends. */
export const tempDir = async (t: TestContext): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rankcheck-journal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
