import type { SerpKind } from './serp.ts';

export type RowStatus = 'FOUND' | 'NOT_IN_TOP_20' | 'FAILED' | 'SKIPPED';
export type FailureReason =
  | 'captcha-timeout'
  | 'hard-block'
  | 'storm-stop'
  | 'layout-changed'
  | 'unexpected-page'
  | 'navigation-error'
  | 'extension-missing'
  | 'stopped-by-user'
  | 'internal-error';
export type SkipReason = 'empty-keyword' | 'invalid-url' | 'has-ranking' | 'excluded';

export interface RowKey {
  sheet: string;
  row: number;
  keyword: string;
  domain: string | null;
}

/** Stable string id of a row. */
export const rowKeyId = (k: RowKey): string => `${k.sheet}\u0000${k.row}\u0000${k.keyword}\u0000${k.domain}`;

export interface InputRow {
  key: RowKey;
  url: string; // raw cell text
  existingRanking: string | number | null;
  skip?: SkipReason; // set by readRows: the row is SKIPPED without being searched
}

export interface MatchedResult {
  page: 1 | 2;
  positionOnPage: number; // 1-based among numbered items on that page
  builtinRank: number; // start + position
  extensionRank: number | null; // data-rank read from the page, if the extension numbered it
  extensionHighlightRank: number | null; // first item the extension highlighted on this page, if any
  shownUrl: string; // <cite> text, or direct href when available
  title: string;
}

export interface PageRecord {
  page: 1 | 2;
  serpUrl: string;
  loadedAt: string;
  loadMs: number;
  kind: SerpKind; // see serp.ts
  numberedCount: number;
  extensionActive: boolean;
  screenshot: string | null; // path relative to the run folder
  notes: string[]; // e.g. 'corrected-query: …'
}

export interface RowResult {
  key: RowKey;
  status: RowStatus;
  rank: number | null; // what goes into the ranking column when FOUND
  rankSource: 'extension' | 'builtin' | null;
  match: MatchedResult | null;
  pages: PageRecord[];
  checkedAt: string | null; // time of the decisive page
  attempt: number; // 1-based
  failure?: FailureReason;
  skip?: SkipReason;
  notes: string[];
}
