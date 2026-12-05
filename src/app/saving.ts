// Writes the filled workbook of one run (docs/design.md, "The filled workbook"): every `output.save_every_rows`
// finished rows or `output.save_every_s` seconds, and on pause, stop and finish. When the file cannot be replaced
// (Excel holds it open) it says so and tries again; the journal has every result meanwhile.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config, JournalEvent, RunPhase, WorkbookIO } from '../contracts/index.ts';
import { WorkbookLockedError } from '../contracts/index.ts';
import { INPUT_DIR, readRunInfo } from '../journal/index.ts';
import type { OpenRun } from '../server/index.ts';

export const RETRY_MS = 30_000;

export interface SaverOptions {
  run: OpenRun;
  workbook: WorkbookIO;
  output(): Config['output'];
  /** The banner text while the workbook cannot be saved; null once it has been. */
  notice(text: string | null): void;
  warn(text: string): void;
  /** Another saver's last write of this file, to wait for before the first of this one. */
  after?: Promise<unknown>;
  retryMs?: number;
}

export interface WorkbookSaver {
  /** Saves now if anything is unsaved. False when it could not be written. */
  flush(): Promise<boolean>;
  /** Stops listening and retrying, after one last try. */
  close(): Promise<boolean>;
}

/** The phases in which the run has come to rest, and the person may open the workbook. */
const AT_REST = new Set<RunPhase>(['paused', 'stopped', 'finished']);

/** `<stem>.ranked.xlsx`, from the name the workbook had when the run was created. */
export const rankedName = (inputName: string): string => `${path.parse(inputName).name}.ranked.xlsx`;

export function saveWorkbook(options: SaverOptions): WorkbookSaver {
  const { run, workbook, output } = options;
  const retryMs = options.retryMs ?? RETRY_MS;
  // A resumed or carried-over run already has results, and its workbook may be missing or behind.
  let unsaved = run.results.size;
  let failing = false;
  let timer: NodeJS.Timeout | null = null;
  let chain: Promise<unknown> = options.after ?? Promise.resolve();
  let phase = run.engine.status().phase;

  const schedule = (ms: number): void => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, ms);
    timer.unref();
  };

  const unschedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const record = async (event: JournalEvent): Promise<void> => {
    await run.journal.append(event).catch((error: Error) => options.warn(`the journal: ${error.message}`));
  };

  const write = async (): Promise<boolean> => {
    if (unsaved === 0) return true;
    const covered = unsaved;
    const rows = run.results.size;
    let name = rankedName(run.fileName);
    try {
      // The run folder keeps the workbook under the name it first had; a resume may have uploaded it renamed.
      const { input } = await readRunInfo(run.runFolder);
      name = rankedName(input.fileName);
      const bytes = await readFile(path.join(run.runFolder, INPUT_DIR, input.fileName));
      await workbook.writeFilled(
        bytes,
        run.sheet,
        run.columns,
        [...run.results.values()],
        output(),
        path.join(run.runFolder, name),
      );
    } catch (error) {
      const text =
        error instanceof WorkbookLockedError
          ? `Close ${name} in Excel to let rankcheck save`
          : `rankcheck cannot save ${name}: ${(error as Error).message}`;
      // Said once, not at every retry.
      if (!failing) {
        await record({ at: new Date().toISOString(), t: 'workbook-save-failed', error: (error as Error).message });
        options.notice(text);
      }
      failing = true;
      unschedule();
      schedule(retryMs);
      return false;
    }
    unsaved -= covered;
    await record({ at: new Date().toISOString(), t: 'workbook-saved', rows });
    if (failing) options.notice(null);
    failing = false;
    unschedule();
    if (unsaved > 0) schedule(output().save_every_s * 1000);
    return true;
  };

  const flush = (): Promise<boolean> => {
    const done = chain.then(write, write);
    chain = done;
    return done;
  };

  const offRow = run.engine.onRowFinished(() => {
    unsaved++;
    if (failing) return; // the retry takes it along
    if (unsaved >= output().save_every_rows) void flush();
    else schedule(output().save_every_s * 1000);
  });
  const offStatus = run.engine.onStatus((status) => {
    const arrived = status.phase !== phase && AT_REST.has(status.phase);
    phase = status.phase;
    if (arrived) void flush();
  });
  if (unsaved > 0) void flush();

  return {
    flush,
    async close() {
      offRow();
      offStatus();
      const saved = await flush();
      unschedule();
      return saved;
    },
  };
}
