// history.csv: one line per run session, appended when the session ends. Excel locks the file while it is open, so
// a line that cannot be written is kept (also across restarts) and tried again.
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { JournalEvent, RunPhase } from '../contracts/index.ts';
import { appendHistory, historyLine } from '../metrics/index.ts';
import type { OpenRun } from '../server/index.ts';

export const HISTORY_FILE = 'history.csv';
export const PENDING_FILE = 'history-pending.jsonl';
export const RETRY_MS = 30_000;

type Line = Record<string, string | number>;

export interface HistoryOptions {
  /** Where history.csv lives: `%LOCALAPPDATA%\rankcheck`. */
  dir: string;
  warn(text: string): void;
  retryMs?: number;
  append?: typeof appendHistory;
}

export interface HistoryWriter {
  /** Follows a run: a line for every session of it that ends from now on. */
  watch(run: OpenRun): void;
  /** Resolves when what has ended so far is written, or kept for later. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

const ENDED = new Set<RunPhase>(['stopped', 'finished']);

export function historyWriter(options: HistoryOptions): HistoryWriter {
  const { dir, warn } = options;
  const append = options.append ?? appendHistory;
  const retryMs = options.retryMs ?? RETRY_MS;
  const file = path.join(dir, HISTORY_FILE);
  const pendingFile = path.join(dir, PENDING_FILE);
  let chain: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | null = null;
  let warned = false;
  const offs: (() => void)[] = [];

  const queued = (work: () => Promise<void>): Promise<void> => {
    chain = chain.then(work).catch((error: Error) => warn(`history.csv: ${error.message}`));
    return chain;
  };

  const readPending = async (): Promise<Line[]> => {
    const text = await readFile(pendingFile, 'utf8').catch(() => '');
    return text.split('\n').flatMap((line) => {
      try {
        return line ? [JSON.parse(line) as Line] : [];
      } catch {
        return []; // cut off by a crash
      }
    });
  };

  const keep = async (lines: Line[]): Promise<void> => {
    if (lines.length === 0) return rm(pendingFile, { force: true });
    await writeFile(`${pendingFile}.tmp`, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
    await rename(`${pendingFile}.tmp`, pendingFile);
  };

  /** Writes `added` after whatever is still waiting, and keeps what cannot be written yet. */
  const write = async (added: Line[]): Promise<void> => {
    const lines = [...(await readPending()), ...added];
    if (lines.length === 0) return;
    let written = 0;
    try {
      for (const line of lines) {
        await append(file, line);
        written++;
      }
    } catch (error) {
      if (!warned) warn(`history.csv cannot be written (open in Excel?), trying again: ${(error as Error).message}`);
      warned = true;
    }
    await keep(lines.slice(written));
    if (written === lines.length) warned = false;
    else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        void queued(() => write([]));
      }, retryMs);
      timer.unref();
    }
  };

  void queued(() => write([]));

  return {
    watch(run) {
      // Sessions that started before now were recorded, or lost, by whoever ran them.
      const since = Date.now();
      const recorded = new Set<string>();
      let phase = run.engine.status().phase;
      const record = async (): Promise<void> => {
        const events: JournalEvent[] = [];
        for await (const event of run.journal.readAll()) events.push(event);
        const session = events.findLast((event) => event.t === 'session-started');
        // A browser that failed to start ends the phase without a session of its own.
        if (!session || Date.parse(session.at) < since || recorded.has(session.sessionId)) return;
        recorded.add(session.sessionId);
        await write([historyLine(events)]);
      };
      offs.push(
        run.engine.onStatus((status) => {
          const ended = status.phase !== phase && ENDED.has(status.phase);
          phase = status.phase;
          if (ended) void queued(record);
        }),
      );
    },
    idle: () => chain,
    async close() {
      for (const off of offs.splice(0)) off();
      await chain;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
