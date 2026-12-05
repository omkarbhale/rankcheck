// Builds synthetic journals for the metrics tests. Times are seconds after START.
import type {
  Config,
  FailureReason,
  JournalEvent,
  PolicyState,
  RowKey,
  RowStatus,
  SerpKind,
  SlotKind,
} from '../contracts/index.ts';
import { rowKeyId } from '../contracts/index.ts';

export const START = Date.parse('2026-12-05T09:00:00.000Z');
export const ms = (seconds: number): number => START + seconds * 1000;
const iso = (seconds: number): string => new Date(ms(seconds)).toISOString();

/** Only the settings the metrics read. */
export function config(minGapS = 12, maxGapS = 30): Config {
  return {
    pacing: {
      min_gap_s: minGapS,
      max_gap_s: maxGapS,
      break_every_min: 40,
      break_every_max: 80,
      break_min_s: 120,
      break_max_s: 360,
    },
    concurrency: { tabs: 1 },
    captcha: { backoff_factor: 1.5, backoff_searches: 30 },
  } as Config;
}

const key = (row: number): RowKey => ({ sheet: 'Sheet1', row, keyword: `keyword ${row}`, domain: 'example.com' });

export const sessionStarted = (at: number, cfg = config()): JournalEvent => ({
  at: iso(at),
  t: 'session-started',
  sessionId: `s-${at}`,
  config: cfg,
  chromeVersion: '158.0.0.0',
  extension: { loaded: true, id: 'x', version: '0.8.1' },
});

export const sessionEnded = (at: number): JournalEvent => ({ at: iso(at), t: 'session-ended' });

export const runState = (at: number, state: 'running' | 'paused' | 'stopped' | 'finished'): JournalEvent => ({
  at: iso(at),
  t: 'run-state',
  state,
  by: 'user',
});

export const policy = (at: number, state: PolicyState): JournalEvent => ({ at: iso(at), t: 'policy', state });

export function load(
  at: number,
  row: number | null,
  options: { page?: 1 | 2; kind?: SerpKind; loadMs?: number; numbered?: number; slot?: SlotKind } = {},
): JournalEvent {
  const { page = 1, kind = 'results', loadMs = 1000 } = options;
  const numbered = options.numbered ?? (kind === 'results' ? 9 : 0);
  return {
    at: iso(at),
    t: 'page-loaded',
    rowId: row === null ? null : rowKeyId(key(row)),
    page,
    kind,
    loadMs,
    numberedCount: numbered,
    extensionActive: numbered > 0,
    slot: options.slot ?? (page === 2 ? 'page2' : row === null ? 'canary' : 'page1'),
  };
}

export function finished(
  at: number,
  row: number,
  status: RowStatus = 'FOUND',
  options: {
    ranks?: [extension: number | null, builtin: number];
    extensionActive?: boolean;
    notes?: string[];
    failure?: FailureReason;
  } = {},
): JournalEvent {
  const [extensionRank, builtinRank] = options.ranks ?? [2, 2];
  const extensionActive = options.extensionActive ?? true;
  return {
    at: iso(at),
    t: 'row-finished',
    result: {
      key: key(row),
      status,
      rank: status === 'FOUND' ? (extensionRank ?? builtinRank) : null,
      rankSource: status === 'FOUND' ? (extensionRank === null ? 'builtin' : 'extension') : null,
      match:
        status === 'FOUND'
          ? {
              page: 1,
              positionOnPage: builtinRank,
              builtinRank,
              extensionRank,
              extensionHighlightRank: extensionRank,
              shownUrl: 'https://example.com',
              title: 'Title',
            }
          : null,
      pages:
        status === 'SKIPPED'
          ? []
          : [
              {
                page: 1,
                serpUrl: 'https://www.google.com/search?q=k',
                loadedAt: iso(at),
                loadMs: 1000,
                kind: 'results',
                numberedCount: 9,
                extensionActive,
                screenshot: null,
                notes: [],
              },
            ],
      checkedAt: status === 'SKIPPED' ? null : iso(at),
      attempt: 1,
      ...(options.failure && { failure: options.failure }),
      notes: options.notes ?? [],
    },
  };
}

export const attention = (at: number, reason: 'captcha' | 'consent' = 'captcha'): JournalEvent => ({
  at: iso(at),
  t: 'attention',
  reason,
  rowId: null,
});

export const attentionEnded = (
  at: number,
  waitedS: number,
  outcome: 'resolved' | 'timeout' | 'stopped' = 'resolved',
): JournalEvent => ({ at: iso(at), t: 'attention-ended', outcome, waitedMs: waitedS * 1000 });

export const canary = (at: number, ok: boolean): JournalEvent => ({
  at: iso(at),
  t: 'canary',
  ok,
  rank: ok ? 1 : null,
});
