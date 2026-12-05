// history.csv: one line per run session, the table the settings are tuned from (docs/design.md, "Metrics").
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HistoryLine, JournalEvent } from '../contracts/index.ts';
import { clip, duration } from './intervals.ts';
import { latestResults } from './metrics.ts';
import { readTimeline } from './timeline.ts';

const round = (n: number): number => Math.round(n * 100) / 100;

/**
 * The line for the last session in `events`, so it can be given the whole journal when a session ends. The settings
 * are the ones the session started with. Empty when there is no session.
 */
export const historyLine: HistoryLine = (events: Iterable<JournalEvent>): Record<string, string | number> => {
  const all = [...events];
  const lastAt = all.reduce((latest, e) => Math.max(latest, Date.parse(e.at)), 0);
  const timeline = readTimeline(all, lastAt);
  const index = timeline.sessions.length - 1;
  const session = timeline.sessions[index];
  if (!session) return {};

  const inSession = <T extends { session: number }>(items: T[]): T[] => items.filter((i) => i.session === index);
  const results = latestResults(inSession(timeline.finished));
  const loads = inSession(timeline.loads);
  const captchas = loads.filter((l) => l.kind === 'captcha').length;
  const minutes = duration(clip(timeline.active, session.start, session.end)) / 60_000;
  const searched = results.filter((r) => r.status !== 'SKIPPED').length;
  const { pacing, concurrency, captcha } = session.config ?? {};

  return {
    start: new Date(session.start).toISOString(),
    end: new Date(session.end).toISOString(),
    rows: results.length,
    page_loads: loads.length,
    captchas,
    captchas_per_100: loads.length === 0 ? 0 : round((captchas * 100) / loads.length),
    rows_per_min: minutes === 0 ? 0 : round(searched / minutes),
    storms: inSession(timeline.stops).filter((s) => s.reason === 'storm').length,
    min_gap_s: pacing?.min_gap_s ?? '',
    max_gap_s: pacing?.max_gap_s ?? '',
    break_every_min: pacing?.break_every_min ?? '',
    break_every_max: pacing?.break_every_max ?? '',
    break_min_s: pacing?.break_min_s ?? '',
    break_max_s: pacing?.break_max_s ?? '',
    tabs: concurrency?.tabs ?? '',
    backoff_factor: captcha?.backoff_factor ?? '',
    backoff_searches: captcha?.backoff_searches ?? '',
  };
};

const csvField = (value: string | number): string => {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

const csvLine = (values: readonly (string | number)[]): string => `${values.map(csvField).join(',')}\r\n`;

/** The highest-numbered of `history.csv`, `history-2.csv`, …; 0 when there is none. */
async function newestNumber(folder: string, stem: string, extension: string): Promise<number> {
  let newest = 0;
  for (const name of await readdir(folder)) {
    if (name === stem + extension) newest = Math.max(newest, 1);
    else if (name.startsWith(`${stem}-`) && name.endsWith(extension)) {
      const number = name.slice(stem.length + 1, name.length - extension.length);
      if (/^\d+$/.test(number)) newest = Math.max(newest, Number(number));
    }
  }
  return newest;
}

/**
 * Appends one line to the history at `file`, writing the header first in a new file. When the newest history file
 * has other columns, it is left alone and the next `history-<n>.csv` is started. Returns the file written to, or
 * null for an empty line. Fails, writing nothing, when the file cannot be written (for example open in Excel).
 */
export async function appendHistory(file: string, line: Record<string, string | number>): Promise<string | null> {
  const columns = Object.keys(line);
  if (columns.length === 0) return null;
  const header = csvLine(columns);
  const row = csvLine(Object.values(line));
  const { dir, name, ext } = path.parse(path.resolve(file));
  const numbered = (n: number): string => path.join(dir, n === 1 ? `${name}${ext}` : `${name}-${n}${ext}`);

  await mkdir(dir, { recursive: true });
  const newest = await newestNumber(dir, name, ext);
  if (newest > 0) {
    const target = numbered(newest);
    const content = await readFile(target, 'utf8');
    if (content === '') {
      await writeFile(target, header + row);
      return target;
    }
    // Excel may add a byte-order mark when it saves the file.
    if (content.replace(/^﻿/, '').split(/\r?\n/, 1)[0] === header.trimEnd()) {
      await appendFile(target, content.endsWith('\n') ? row : `\r\n${row}`);
      return target;
    }
  }
  const target = numbered(newest + 1);
  await writeFile(target, header + row, { flag: 'wx' });
  return target;
}
