import type { MatchMode } from './config.ts';

export type SerpKind = 'results' | 'no-results' | 'captcha' | 'consent' | 'hard-block' | 'unexpected';

export interface SerpItem {
  index: number; // 0-based among result_selector matches
  builtinRank: number;
  extensionRank: number | null; // parsed data-rank, null if absent
  extensionHighlighted: boolean; // has class serptrends-item
  shownUrl: string;
  host: string | null; // lower-case host parsed from shownUrl/href, without 'www.'
  title: string;
  text: string; // innerText, for match mode 'extension-text' (trimmed to 2000 chars)
}

export interface SerpAnalysis {
  kind: SerpKind;
  start: number;
  items: SerpItem[];
  resultTitleCount: number; // '#rso a h3' count, for the layout guard
  extensionActive: boolean; // any item carries data-rank + serp-rank class
  nextPageHref: string | null;
  correctedQuery: string | null;
}

export interface SerpPageScriptOptions {
  resultSelector: string;
  startParam: string;
  nextLinkSelector: string;
}

/**
 * Type of `SERP_ANALYSE_SOURCE`, which src/serp exports. Page-side: a self-contained function source string
 * evaluated with Runtime.evaluate, of signature `(opts: SerpPageScriptOptions) => SerpAnalysis`.
 */
export type SerpAnalyseSource = string;

/**
 * Type of `SERP_DECORATE_SOURCE`, which src/serp exports. Page-side function source of signature
 * `(d: Decoration) => void`: highlight, banner, fallback numbers.
 */
export type SerpDecorateSource = string;

export interface Decoration {
  highlightIndex: number | null;
  banner: string | null;
  fallbackNumbers: { resultSelector: string; start: number; label: string } | null;
}

// Node-side, pure:
export type MatchTarget = (items: SerpItem[], domain: string, mode: MatchMode) => SerpItem | null;
export type DomainOf = (rawUrl: string) => string | null; // 'https://www.Example.com/x' -> 'example.com'
