import type { JournalEvent } from './journal.ts';
import type { FailureReason, RowStatus } from './rows.ts';

export interface MetricsSnapshot {
  window: 'run' | 'last10m';
  rowsDone: number;
  rowsPerMin: number;
  pageLoads: number;
  pageLoadsPerMin: number;
  pageLoadsPerRow: number;
  captchas: number;
  captchasPer100Loads: number;
  captchasPerMin: number;
  captchasPerHour: number;
  loadsBetweenCaptchas: { last: number | null; mean: number | null };
  solveMs: { median: number | null; max: number | null };
  waitingForPersonMs: number;
  breaks: number;
  cooldowns: number;
  backoffs: number;
  storms: number;
  hardBlocks: number;
  outcomes: Record<RowStatus, number>;
  failuresByReason: Partial<Record<FailureReason, number>>;
  loadMs: { p50: number | null; p90: number | null };
  numberedPerPageMedian: number | null;
  extensionAgreement: number | null;
  highlightAgreement: number | null;
  gapS: { mean: number | null; p10: number | null; p90: number | null; configuredMin: number; configuredMax: number };
  canary: { checks: number; misses: number; last: boolean | null };
  etaMs: number | null;
}

export interface MinuteBucket {
  minute: string;
  pageLoads: number;
  captchas: number;
  state: 'running' | 'break' | 'cooldown' | 'paused';
}

export type ComputeMetrics = (
  events: Iterable<JournalEvent>,
  nowMs: number,
  remainingRows?: number, // rows still to search, which the journal does not record; etaMs is null without it
) => { run: MetricsSnapshot; last10m: MetricsSnapshot; minutes: MinuteBucket[] };
export type HistoryLine = (events: Iterable<JournalEvent>) => Record<string, string | number>; // one CSV row per session
