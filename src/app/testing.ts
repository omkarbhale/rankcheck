// A run as the server hands it to the application, with an engine the tests drive by hand.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { testConfig } from '../browser/testing.ts';
import type {
  EngineStatus,
  InputRow,
  JournalEvent,
  RowResult,
  RowStatus,
  RunEngine,
  RunPhase,
} from '../contracts/index.ts';
import { rowKeyId } from '../contracts/index.ts';
import { createRunFolder, INPUT_DIR, openJournal, writeRunInfo } from '../journal/index.ts';
import type { OpenRun } from '../server/index.ts';
import { sampleWorkbook } from '../server/testing.ts';

export class StubEngine implements RunEngine {
  phase: RunPhase = 'idle';
  readonly #status = new Set<(s: EngineStatus) => void>();
  readonly #rows = new Set<(r: RowResult) => void>();

  status(): EngineStatus {
    const counts = { FOUND: 0, NOT_IN_TOP_20: 0, FAILED: 0, SKIPPED: 0, pending: 0, 'in-progress': 0 };
    return {
      phase: this.phase,
      policy: { s: 'ready' },
      runId: null,
      counts,
      current: [],
      attention: null,
      message: null,
    };
  }
  onStatus(listener: (s: EngineStatus) => void): () => void {
    this.#status.add(listener);
    return () => void this.#status.delete(listener);
  }
  onRowFinished(listener: (r: RowResult) => void): () => void {
    this.#rows.add(listener);
    return () => void this.#rows.delete(listener);
  }
  to(phase: RunPhase): void {
    this.phase = phase;
    for (const listener of this.#status) listener(this.status());
  }
  finish(result: RowResult): void {
    for (const listener of this.#rows) listener(result);
  }
  open = async (): Promise<void> => {};
  start = async (): Promise<void> => {};
  pause = async (): Promise<void> => {};
  resume = async (): Promise<{ ok: boolean }> => ({ ok: true });
  stop = async (): Promise<void> => {};
  retryFailed = async (): Promise<number> => 0;
}

export const result = (row: number, status: RowStatus = 'FOUND', rank = 3): RowResult => ({
  key: { sheet: 'Sheet1', row, keyword: `keyword ${row}`, domain: 'example.com' },
  status,
  rank: status === 'FOUND' ? rank : null,
  rankSource: status === 'FOUND' ? 'extension' : null,
  match: null,
  pages: [],
  checkedAt: new Date().toISOString(),
  attempt: 1,
  notes: [],
});

export interface StubRun extends OpenRun {
  engine: StubEngine;
  events(): Promise<JournalEvent[]>;
  /** As the server and the engine do: journalled, then in `results`, then announced. */
  finishRow(row: RowResult): Promise<void>;
}

/** A run folder under `outputDir`, as the server creates one. */
export async function stubRun(
  outputDir: string,
  options: { createdAt?: string; sha256?: string; fileName?: string; results?: RowResult[] } = {},
): Promise<StubRun> {
  const { createdAt = new Date().toISOString(), sha256 = 'a'.repeat(64), fileName = 'keywords.xlsx' } = options;
  const { runId, folder } = await createRunFolder(outputDir, fileName);
  await writeFile(path.join(folder, INPUT_DIR, fileName), await sampleWorkbook(5));
  const columns = { keyword: 'A', url: 'B', ranking: 'C', headerRow: 1 };
  const input = { fileName, sha256, sheet: 'Sheet1' };
  const config = testConfig(outputDir);
  await writeRunInfo(folder, { runId, createdAt, input, columns, appVersion: 'test', config });
  const journal = openJournal(folder);
  const results = new Map<string, RowResult>();
  const engine = new StubEngine();
  const run: StubRun = {
    runId,
    runFolder: folder,
    fileName,
    sheet: 'Sheet1',
    columns,
    rows: [] as InputRow[],
    results,
    journal,
    channel: { send: () => {}, onMessage: () => () => {} },
    engine,
    async events() {
      const events: JournalEvent[] = [];
      for await (const event of journal.readAll()) events.push(event);
      return events;
    },
    async finishRow(row) {
      await journal.append({ at: new Date().toISOString(), t: 'row-finished', result: row });
      results.set(rowKeyId(row.key), row);
      engine.finish(row);
    },
  };
  for (const row of options.results ?? []) await run.finishRow(row);
  return run;
}

export async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The events that begin a session, as the engine writes them. */
export const sessionStarted = (dir: string, sessionId: string): JournalEvent => ({
  at: new Date().toISOString(),
  t: 'session-started',
  sessionId,
  config: testConfig(dir),
  chromeVersion: 'test',
  extension: { loaded: true, id: 'x', version: '1' },
});
