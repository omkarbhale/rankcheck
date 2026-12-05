// canary.found_rate_watch (docs/design.md, "Anti-flagging behaviour"): warns, without stopping, when the found rate
// over the last 50 searched rows falls below half the rate of the previous run of the same sheet.
import type { JournalEvent, RowResult } from '../contracts/index.ts';
import { rowKeyId } from '../contracts/index.ts';
import { foldJournal, listRuns, openJournal, readRunInfo } from '../journal/index.ts';
import type { OpenRun } from '../server/index.ts';

export const WINDOW = 50;

export const FOUND_RATE_NOTICE =
  'Far fewer rows are being found than in the previous run: check a few results by hand.';

export interface FoundRateOptions {
  run: OpenRun;
  /** `output.dir`, where the earlier runs are. */
  outputDir: string;
  notice(text: string | null): void;
  warn(text: string): void;
}

const searched = (result: RowResult): boolean => result.status === 'FOUND' || result.status === 'NOT_IN_TOP_20';

const rate = (results: readonly RowResult[]): number =>
  results.filter((result) => result.status === 'FOUND').length / results.length;

const percent = (value: number): string => `${Math.round(value * 100)} %`;

async function eventsOf(journal: { readAll(): AsyncIterable<JournalEvent> }): Promise<JournalEvent[]> {
  const events: JournalEvent[] = [];
  for await (const event of journal.readAll()) events.push(event);
  return events;
}

/**
 * The found rate of the newest earlier run of the same sheet (of the same workbook, or of one with the same name)
 * that searched at least `WINDOW` rows. Null when there is none.
 */
export async function previousFoundRate(
  run: OpenRun,
  outputDir: string,
  warn: (text: string) => void,
): Promise<number | null> {
  const current = await readRunInfo(run.runFolder);
  for (const { folder, info } of await listRuns(outputDir, warn)) {
    if (info.runId === current.runId || info.createdAt > current.createdAt) continue;
    const { input } = info;
    if (input.sheet !== current.input.sheet) continue;
    if (input.sha256 !== current.input.sha256 && input.fileName !== current.input.fileName) continue;
    const results = [...foldJournal(await eventsOf(openJournal(folder, { onWarning: warn }))).latest.values()];
    const done = results.filter(searched);
    if (done.length >= WINDOW) return rate(done);
  }
  return null;
}

/** Watches one run. Resolves to the function that stops watching and takes the warning down. */
export async function watchFoundRate(options: FoundRateOptions): Promise<() => void> {
  const { run, notice, warn } = options;
  // What this run searched itself: rows carried over from an earlier run come before its first session.
  const recent = new Map<string, RowResult>();
  const add = (result: RowResult): void => {
    const id = rowKeyId(result.key);
    recent.delete(id);
    if (searched(result)) recent.set(id, result);
    if (recent.size > WINDOW) recent.delete(recent.keys().next().value!);
  };

  // Listening before the files are read, so that no row slips between.
  const live: RowResult[] = [];
  let ready = false;
  let previous: number | null = null;
  let warning = false;

  const judge = (): void => {
    if (previous === null || recent.size < WINDOW) return;
    const now = rate([...recent.values()]);
    const low = now < previous / 2;
    if (low === warning) return;
    warning = low;
    if (low) {
      warn(
        `found rate over the last ${WINDOW} rows is ${percent(now)}, under half of the previous run's ` +
          `${percent(previous)}: the domain may be filtered for this network`,
      );
    }
    notice(low ? FOUND_RATE_NOTICE : null);
  };

  const off = run.engine.onRowFinished((result) => {
    if (!ready) return void live.push(result);
    add(result);
    judge();
  });

  previous = await previousFoundRate(run, options.outputDir, warn);
  if (previous !== null) {
    let session = false;
    for (const event of await eventsOf(run.journal)) {
      if (event.t === 'session-started') session = true;
      else if (session && event.t === 'row-finished') add(event.result);
    }
  }
  live.forEach(add);
  ready = true;
  judge();

  return () => {
    off();
    if (warning) notice(null);
    warning = false;
  };
}
