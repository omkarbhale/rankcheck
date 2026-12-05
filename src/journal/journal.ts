// The append-only event log of a run: one JSON object per line in <runFolder>/journal.jsonl.
import { appendFile, open, readFile, truncate } from 'node:fs/promises';
import path from 'node:path';
import type { Journal, JournalEvent } from '../contracts/index.ts';

export const JOURNAL_FILE = 'journal.jsonl';

export interface JournalOptions {
  /** Receives the notice about a truncated last line. Defaults to `console.warn`. */
  onWarning?: (message: string) => void;
}

const NEWLINE = 0x0a;
/** Events that must survive a power cut. Syncing them also flushes every line written before them. */
const DURABLE: ReadonlySet<JournalEvent['t']> = new Set(['row-finished', 'run-state']);

const parseLine = (line: string): JournalEvent | null => {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && 't' in value ? (value as JournalEvent) : null;
  } catch {
    return null;
  }
};

const readIfPresent = async (file: string): Promise<Buffer> => {
  try {
    return await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Buffer.alloc(0);
    throw error;
  }
};

/**
 * Makes the file safe to append to. A crash mid-write can leave half a line at the end, and appending after it
 * would glue the next event onto the fragment, so the fragment is cut off. A complete last event that only lost
 * its newline is kept.
 */
const repairTail = async (file: string, warn: (message: string) => void): Promise<void> => {
  const bytes = await readIfPresent(file);
  if (bytes.length === 0) return;
  const terminated = bytes[bytes.length - 1] === NEWLINE;
  const end = terminated ? bytes.length - 1 : bytes.length;
  const start = bytes.subarray(0, end).lastIndexOf(NEWLINE) + 1;
  if (parseLine(bytes.toString('utf8', start, end)) === null) {
    warn(`${file}: removing a truncated last line (${bytes.length - start} bytes)`);
    await truncate(file, start);
  } else if (!terminated) {
    await appendFile(file, '\n');
  }
};

/**
 * Opens the journal of a run folder. The file is created by the first `append`. Use one instance per run folder:
 * it keeps concurrent appends from interleaving. No file handle stays open between calls.
 */
export const openJournal = (runFolder: string, options: JournalOptions = {}): Journal => {
  const file = path.join(runFolder, JOURNAL_FILE);
  const warn = options.onWarning ?? ((message: string) => console.warn(message));
  let tailChecked = false;
  let queue: Promise<unknown> = Promise.resolve();

  const write = async (line: string, durable: boolean): Promise<void> => {
    if (!tailChecked) {
      await repairTail(file, warn);
      tailChecked = true;
    }
    try {
      const handle = await open(file, 'a');
      try {
        await handle.appendFile(line);
        if (durable) await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      tailChecked = false; // a failed write may have left half a line behind
      throw error;
    }
  };

  return {
    append(event: JournalEvent): Promise<void> {
      const line = `${JSON.stringify(event)}\n`; // serialised now, so later changes to the object are not logged
      const durable = DURABLE.has(event.t);
      const done = queue.then(() => write(line, durable));
      queue = done.catch(() => {});
      return done;
    },

    /**
     * Yields the events appended so far. An unreadable last line is skipped with a warning. An unreadable line
     * anywhere else is not something a crash produces, so it throws rather than silently dropping results.
     */
    async *readAll(): AsyncIterable<JournalEvent> {
      await queue;
      const lines = (await readIfPresent(file)).toString('utf8').split('\n');
      if (lines.at(-1) === '') lines.pop();
      for (const [index, line] of lines.entries()) {
        const event = parseLine(line);
        if (event !== null) yield event;
        else if (index === lines.length - 1) warn(`${file}: ignoring a truncated last line`);
        else throw new Error(`${file}: line ${index + 1} is not a journal event`);
      }
    },
  };
};
