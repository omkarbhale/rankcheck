// The journal is the single source of truth: one JSON object per line, fsynced on row-finished.
import type { ExtensionState } from './browser.ts';
import type { Config } from './config.ts';
import type { AttentionOutcome, AttentionReason } from './handoff.ts';
import type { PolicyState, SlotKind } from './policy.ts';
import type { InputRow, RowResult } from './rows.ts';
import type { SerpKind } from './serp.ts';
import type { ColumnMap } from './workbook.ts';

export type JournalEvent = { at: string } & (
  | {
      t: 'run-created';
      runId: string;
      input: { fileName: string; sha256: string; sheet: string };
      columns: ColumnMap;
      appVersion: string;
    }
  | { t: 'session-started'; sessionId: string; config: Config; chromeVersion: string; extension: ExtensionState }
  | { t: 'config-changed'; keys: string[]; config: Config }
  | { t: 'row-started'; rowId: string; attempt: number }
  | {
      t: 'page-loaded';
      rowId: string | null;
      page: 1 | 2;
      kind: SerpKind;
      loadMs: number;
      numberedCount: number;
      extensionActive: boolean;
      slot: SlotKind;
    }
  | { t: 'attention'; reason: AttentionReason; rowId: string | null }
  | { t: 'attention-ended'; outcome: AttentionOutcome; waitedMs: number }
  | { t: 'row-finished'; result: RowResult }
  | { t: 'policy'; state: PolicyState }
  | { t: 'canary'; ok: boolean; rank: number | null }
  | {
      t: 'run-state';
      state: 'running' | 'paused' | 'stopped' | 'finished';
      by: 'user' | 'policy' | 'error';
      reason?: string;
    }
  | { t: 'workbook-saved'; rows: number }
  | { t: 'workbook-save-failed'; error: string }
  | { t: 'session-ended' }
);

export interface Journal {
  append(e: JournalEvent): Promise<void>;
  readAll(): AsyncIterable<JournalEvent>;
}

/** Fold of the journal. */
export interface RunState {
  runId: string;
  latest: Map<string, RowResult>;
  inProgress: Set<string>;
  attempts: Map<string, number>;
}

export type FoldJournal = (events: Iterable<JournalEvent>) => RunState;
export type CarryOver = (previous: RunState, rows: InputRow[]) => Map<string, RowResult>; // reuse results whose key is unchanged
