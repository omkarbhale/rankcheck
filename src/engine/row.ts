// The per-row procedure of docs/design.md, "Search procedure for one row". It owns no run state: everything
// shared between rows and tabs is reached through RowHost, which the engine implements.
import { existsSync } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  AttentionOutcome,
  AttentionReason,
  Config,
  FailureReason,
  InputRow,
  MatchedResult,
  MatchTarget,
  PageRecord,
  PolicyDecision,
  RowResult,
  SearchTab,
  SerpAnalysis,
  SerpItem,
  SerpKind,
  SkipReason,
  SlotKind,
} from '../contracts/index.ts';
import { rowKeyId } from '../contracts/index.ts';
import { screenshotName } from './names.ts';

/** The run is stopping, or the browser went away, before the row was decided. The row stays unfinished. */
export class Interrupted extends Error {}

export type PauseCause = 'layout-changed' | 'unexpected-page' | 'extension-missing' | 'hard-block';

export interface RowHost {
  readonly runFolder: string;
  readonly matchTarget: MatchTarget;
  config(): Config;
  now(): number;
  /** Resolves when a page load may start. Throws Interrupted when none will be granted. */
  acquireSlot(kind: SlotKind): Promise<void>;
  /** This worker's tab, with the site list and the blocked domains set for `domain`. */
  prepareTab(domain: string): Promise<SearchTab>;
  /** Counts pages in progress: +1 when a worker starts using its tab, -1 when it is done. */
  busy(delta: 1 | -1): void;
  step(page: 1 | 2, step: string): void;
  /** Where the tab ended up, which the visible-window hand-off reopens. */
  landed(tab: SearchTab, url: string): void;
  /** Gives back a granted slot whose page load never completed. */
  releaseSlot(): void;
  pageLoaded(event: {
    rowId: string | null;
    page: 1 | 2;
    kind: SerpKind;
    loadMs: number;
    numberedCount: number;
    extensionActive: boolean;
    slot: SlotKind;
  }): Promise<PolicyDecision>;
  attention(tab: SearchTab, reason: AttentionReason): Promise<AttentionOutcome>;
  /** True when the browser behind this tab has since been closed or relaunched. */
  isStale(tab: SearchTab): boolean;
  /** True when the extension's site list holds only this row's domain, so its highlight is about this row. */
  highlightIsForThisRow(domain: string): boolean;
  /** Why the policy stopped the run on behalf of this row, if it did. */
  stopFailure(rowId: string | null): FailureReason | null;
}

export interface RowOutcome {
  status: 'FOUND' | 'NOT_IN_TOP_20' | 'FAILED';
  rank: number | null;
  rankSource: RowResult['rankSource'];
  match: MatchedResult | null;
  pages: PageRecord[];
  checkedAt: string | null;
  failure?: FailureReason;
  notes: string[];
  /** The run must pause after this row. */
  pause?: PauseCause;
}

export function skipReason(row: InputRow, cfg: Config): SkipReason | null {
  if (row.key.keyword.trim() === '') return 'empty-keyword';
  if (!row.key.domain) return 'invalid-url';
  if (cfg.input.skip_rows_with_ranking && String(row.existingRanking ?? '').trim() !== '') return 'has-ranking';
  return null;
}

export function searchUrl(cfg: Config, keyword: string): string {
  const url = new URL(`https://${cfg.google.domain}/search`);
  url.searchParams.set('q', keyword);
  if (cfg.google.hl) url.searchParams.set('hl', cfg.google.hl);
  if (cfg.google.gl) url.searchParams.set('gl', cfg.google.gl);
  for (const [name, value] of Object.entries(cfg.google.extra_params)) url.searchParams.set(name, value);
  return url.href;
}

/** Google's own Next link when it is a results page on the configured host, else page 1 with `start=10`. */
export function nextPageUrl(cfg: Config, page1Url: string, nextHref: string | null): string {
  if (nextHref) {
    const next = URL.parse(nextHref, page1Url);
    if (next && next.protocol === 'https:' && next.host === cfg.google.domain && next.pathname === '/search') {
      return next.href;
    }
  }
  const url = new URL(page1Url);
  url.searchParams.set(cfg.serp.start_param, '10');
  return url.href;
}

const pad = (n: number): string => String(n).padStart(2, '0');

export function localTime(ms: number): string {
  const d = new Date(ms);
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

interface LoadedPage {
  tab: SearchTab;
  analysis: SerpAnalysis;
  record: PageRecord;
}
type Load = LoadedPage | { failure: FailureReason; record: PageRecord | null; tab: SearchTab; pause?: PauseCause };

interface Search {
  host: RowHost;
  row: InputRow;
  domain: string;
  /** null for the canary, which is not a sheet row: no screenshots, no row events. */
  rowId: string | null;
}

/** Loads one results page, handling the captcha and consent hand-off and one retry after a navigation error. */
async function loadPage(search: Search, page: 1 | 2, url: string, referrer?: string): Promise<Load> {
  const { host, rowId, domain } = search;
  const slot: SlotKind = page === 2 ? 'page2' : rowId === null ? 'canary' : 'page1';
  let navigationErrors = 0;
  for (;;) {
    host.step(page, 'waiting');
    await host.acquireSlot(slot);
    const cfg = host.config();
    const opts = {
      resultSelector: cfg.serp.result_selector,
      startParam: cfg.serp.start_param,
      nextLinkSelector: cfg.serp.next_link_selector,
    };
    // Every granted slot ends in exactly one report to the policy, also when the load throws.
    let reported = false;
    const report = (kind: SerpKind, loadMs: number, analysis: SerpAnalysis | null): Promise<PolicyDecision> => {
      reported = true;
      return host.pageLoaded({
        rowId,
        page,
        kind,
        loadMs,
        numberedCount: analysis?.items.length ?? 0,
        extensionActive: analysis?.extensionActive ?? false,
        slot,
      });
    };

    let tab: SearchTab;
    host.busy(1);
    let busy = true;
    try {
      tab = await host.prepareTab(domain);
      host.step(page, 'loading');
      const loadedAt = new Date(host.now()).toISOString();
      const nav = await tab.navigate(url, referrer);
      host.landed(tab, nav.finalUrl || url);
      if (nav.error) {
        await report('unexpected', nav.loadMs, null);
        if (host.isStale(tab)) throw new Interrupted();
        if (++navigationErrors < 2) continue;
        return { failure: 'navigation-error', record: null, tab };
      }
      await tab.settle(cfg);
      let analysis = await tab.analyse(opts);
      // Google answers 429 with its captcha too; only a 429 without one is a hard block.
      let kind: SerpKind = nav.httpStatus === 429 && analysis.kind !== 'captcha' ? 'hard-block' : analysis.kind;
      const decision = await report(kind, nav.loadMs, analysis);
      const record: PageRecord = {
        page,
        serpUrl: url,
        loadedAt,
        loadMs: nav.loadMs,
        kind,
        numberedCount: analysis.items.length,
        extensionActive: analysis.extensionActive,
        screenshot: null,
        notes: [],
      };

      if (kind === 'captcha' || kind === 'consent') {
        // A storm decided on this very page: do not ask the person for a run that is over.
        if (decision.action === 'stop-run') {
          return { failure: decision.reason === 'hard-block' ? 'hard-block' : 'storm-stop', record, tab };
        }
        host.step(page, 'waiting for you');
        host.busy(-1);
        busy = false;
        const outcome = await host.attention(tab, kind);
        host.busy(1);
        busy = true;
        if (outcome === 'timeout') return { failure: 'captcha-timeout', record, tab };
        if (outcome === 'stopped') {
          const failure = host.stopFailure(rowId);
          if (failure) return { failure, record, tab };
          throw new Interrupted();
        }
        // After a visible-window hand-off the solved page is gone with that browser: load it again.
        if (host.isStale(tab)) continue;
        // The page Google returned is this search's results page: use it, without another request.
        await tab.settle(cfg);
        analysis = await tab.analyse(opts);
        kind = analysis.kind;
        record.kind = kind;
        record.numberedCount = analysis.items.length;
        record.extensionActive = analysis.extensionActive;
      }

      if (analysis.correctedQuery) record.notes.push(`corrected-query: ${analysis.correctedQuery}`);

      if (kind === 'hard-block') {
        return { failure: 'hard-block', record, tab, pause: 'hard-block' };
      }
      const noItems = analysis.items.length === 0;
      if (
        (kind === 'results' || kind === 'unexpected') &&
        noItems &&
        analysis.resultTitleCount >= cfg.serp.layout_guard_min_titles
      ) {
        return { failure: 'layout-changed', record, tab, pause: 'layout-changed' };
      }
      if (kind !== 'results' && kind !== 'no-results') {
        return { failure: 'unexpected-page', record, tab };
      }
      if (cfg.extension.required && !noItems && !analysis.extensionActive) {
        return { failure: 'extension-missing', record, tab, pause: 'extension-missing' };
      }
      return { tab, analysis, record };
    } catch (error) {
      if (!reported) host.releaseSlot();
      throw error;
    } finally {
      if (busy) host.busy(-1);
    }
  }
}

async function takeScreenshot(
  search: Search,
  tab: SearchTab,
  record: PageRecord,
  decoration: { analysis: SerpAnalysis; match: SerpItem | null; verdict: string } | null,
): Promise<void> {
  const { host, row } = search;
  const cfg = host.config();
  if (search.rowId === null || cfg.screenshot.pages === 'none') return;
  host.busy(1);
  try {
    host.step(record.page, 'screenshot');
    if (decoration) {
      const { analysis, match, verdict } = decoration;
      const params = [cfg.google.hl && `hl=${cfg.google.hl}`, cfg.google.gl && `gl=${cfg.google.gl}`].filter(Boolean);
      const banner = [
        'rankcheck',
        `row ${row.key.row}`,
        `"${row.key.keyword}"`,
        [cfg.google.domain.replace(/^www\./, ''), ...params].join(' '),
        localTime(Date.parse(record.loadedAt)),
        `page ${record.page}`,
        verdict,
      ].join(' · ');
      await tab.decorate({
        highlightIndex: cfg.screenshot.highlight && match ? match.index : null,
        banner: cfg.screenshot.banner ? banner : null,
        fallbackNumbers: analysis.extensionActive
          ? null
          : {
              resultSelector: cfg.serp.result_selector,
              start: record.page === 1 ? 0 : 10,
              label: 'numbers by rankcheck, extension not loaded',
            },
      });
    }
    const folder = join(host.runFolder, 'screenshots');
    await mkdir(folder, { recursive: true });
    const name = screenshotName(row.key.row, record.page, row.key.keyword, cfg.screenshot.format, (n) =>
      existsSync(join(folder, n)),
    );
    const path = join(folder, name);
    await tab.screenshot(path, cfg.screenshot);
    // On disk before row-finished is written. Windows needs a writable handle to flush.
    const file = await open(path, 'r+');
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    // Journal paths use '/', which Windows accepts too, so a run folder reads the same everywhere.
    record.screenshot = `screenshots/${name}`;
  } finally {
    host.busy(-1);
  }
}

/** Runs one search of up to two pages. Throws Interrupted when the run stops before the row is decided. */
export async function searchRow(
  host: RowHost,
  row: InputRow,
  options: { canary: boolean; maxPages: 1 | 2 },
): Promise<RowOutcome> {
  const search: Search = {
    host,
    row,
    domain: row.key.domain as string,
    rowId: options.canary ? null : rowKeyId(row.key),
  };
  const pages: PageRecord[] = [];
  const notes: string[] = [];
  const shots: PageRecord[] = [];

  const done = (outcome: Partial<RowOutcome> & Pick<RowOutcome, 'status'>): RowOutcome => ({
    rank: null,
    rankSource: null,
    match: null,
    checkedAt: pages.at(-1)?.loadedAt ?? null,
    ...outcome,
    pages,
    notes: [...new Set([...pages.flatMap((p) => p.notes), ...notes])],
  });
  const failed = (failure: FailureReason, pause?: PauseCause): RowOutcome => done({ status: 'FAILED', failure, pause });

  try {
    const page1Url = searchUrl(host.config(), row.key.keyword);
    let url = page1Url;
    for (const page of [1, 2] as const) {
      const load = await loadPage(search, page, url, page === 2 ? page1Url : undefined);
      if (load.record) pages.push(load.record);
      if ('failure' in load) {
        // Proof of what Google showed instead of results.
        if (load.record && (load.failure === 'unexpected-page' || load.failure === 'layout-changed')) {
          await takeScreenshot(search, load.tab, load.record, null);
        }
        return failed(load.failure, load.pause);
      }

      const { tab, analysis, record } = load;
      const cfg = host.config();
      const item = host.matchTarget(analysis.items, search.domain, cfg.match.mode);
      const numberOf = (i: SerpItem): number =>
        analysis.extensionActive && i.extensionRank !== null ? i.extensionRank : i.builtinRank;
      const highlighted = analysis.items.find((i) => i.extensionHighlighted) ?? null;
      if (analysis.extensionActive && host.highlightIsForThisRow(search.domain) && highlighted?.index !== item?.index) {
        notes.push(
          `extension-highlight-differs: page ${page} highlighted ${highlighted ? numberOf(highlighted) : 'none'}, ` +
            `matched ${item ? numberOf(item) : 'none'}`,
        );
      }

      if (item) {
        const rankSource = analysis.extensionActive && item.extensionRank !== null ? 'extension' : 'builtin';
        const rank = numberOf(item);
        if (item.extensionRank !== null && item.extensionRank !== item.builtinRank) {
          notes.push(`extension-builtin-disagree: extension ${item.extensionRank}, built-in ${item.builtinRank}`);
        }
        await takeScreenshot(search, tab, record, {
          analysis,
          match: item,
          verdict: `found at ${rank} (${rankSource})`,
        });
        // Only the page it was found on is proof; drop the earlier one taken in case it was not found at all.
        if (cfg.screenshot.pages === 'decisive') {
          for (const earlier of shots) {
            await rm(join(host.runFolder, earlier.screenshot as string), { force: true });
            earlier.screenshot = null;
          }
        }
        return done({
          status: 'FOUND',
          rank,
          rankSource,
          checkedAt: record.loadedAt,
          match: {
            page,
            positionOnPage: item.index + 1,
            builtinRank: item.builtinRank,
            extensionRank: item.extensionRank,
            extensionHighlightRank: highlighted ? numberOf(highlighted) : null,
            shownUrl: item.shownUrl,
            title: item.title,
          },
        });
      }

      // Page 1 is captured now, while it is still loaded.
      await takeScreenshot(search, tab, record, { analysis, match: null, verdict: 'not on this page' });
      if (record.screenshot) shots.push(record);
      if (analysis.kind === 'no-results' || page === options.maxPages) break;
      url = nextPageUrl(cfg, page1Url, analysis.nextPageHref);
    }
    return done({ status: 'NOT_IN_TOP_20' });
  } catch (error) {
    if (!(error instanceof Interrupted)) throw error;
    // The policy stopped the run on this row's captcha before it could be decided.
    const failure = host.stopFailure(search.rowId);
    if (failure) return failed(failure);
    throw error;
  }
}
