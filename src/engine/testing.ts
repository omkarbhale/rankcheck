// Fakes of everything the run engine consumes (WP3 to WP6, WP8 and the config store), for its tests.
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  BrowserSession,
  Clock,
  Config,
  ConfigStore,
  Decoration,
  DeepPartial,
  EngineStatus,
  HandoffBridge,
  HandoffChannel,
  HandoffClientMsg,
  HandoffServerMsg,
  InputRow,
  Journal,
  JournalEvent,
  LaunchResult,
  MatchTarget,
  Policy,
  PolicyDecision,
  PolicyInput,
  PolicyState,
  RowResult,
  SearchTab,
  SerpAnalysis,
  SerpItem,
  SlotKind,
} from '../contracts/index.ts';
import { createEngine, type Engine } from './engine.ts';

export const START = Date.parse('2026-12-05T09:00:00.000Z');

export function testConfig(): Config {
  return {
    google: { domain: 'www.google.com', hl: 'en', gl: '', extra_params: {} },
    input: {
      sheet: '',
      header_row: 1,
      keyword_column: '',
      url_column: '',
      ranking_column: '',
      skip_rows_with_ranking: false,
    },
    output: {
      dir: '',
      column_prefix: 'RC ',
      added_columns: ['status'],
      not_found_value: '>20',
      failed_value: '',
      save_every_rows: 10,
      save_every_s: 60,
    },
    match: { mode: 'host' },
    extension: { path: '', store_id: 'x', required: true, seed_site_list: true, wait_ms: 0, extra_paths: [] },
    serp: {
      result_selector: 'div[jscontroller="SC7lYd"]',
      start_param: 'start',
      next_link_selector: '#pnnext',
      settle_ms: 0,
      nav_timeout_ms: 1000,
      layout_guard_min_titles: 3,
    },
    chrome: {
      path: '',
      profile_dir: '',
      headless: true,
      window_width: 1366,
      window_height: 900,
      fix_user_agent: true,
      disable_preloading: true,
      extra_args: [],
    },
    pacing: {
      min_gap_s: 12,
      max_gap_s: 30,
      page2_min_gap_s: 4,
      page2_max_gap_s: 10,
      break_every_min: 40,
      break_every_max: 80,
      break_min_s: 120,
      break_max_s: 360,
      max_searches_per_session: 0,
      active_hours: '',
    },
    concurrency: { tabs: 1 },
    captcha: {
      solve_timeout_s: 5,
      cooldown_min_s: 60,
      cooldown_max_s: 180,
      backoff_factor: 1.5,
      backoff_searches: 30,
      storm_count: 2,
      storm_within_searches: 15,
      storm_per_hour: 3,
      storm_cooldown_min: 60,
      hard_block_cooldown_min: 360,
    },
    canary: { keyword: '', domain: '', max_rank: 3, every_rows: 100, misses_to_stop: 2, found_rate_watch: true },
    screenshot: { pages: 'decisive', format: 'jpeg', quality: 70, full_page: true, highlight: true, banner: true },
    retry: { max_attempts: 2, auto_retry_at_end: true },
    ui: { port: 0, open_window: false, sound: false, desktop_notifications: false },
    log: { level: 'info' },
  };
}

function merge(base: any, patch: any): any {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) out[key] = merge(base?.[key], value);
  return out;
}

export class FakeConfig implements ConfigStore {
  config: Config;
  listeners = new Set<(next: Config, keys: string[]) => void>();
  constructor(patch: DeepPartial<Config> = {}) {
    this.config = merge(testConfig(), patch);
  }
  get(): Config {
    return this.config;
  }
  update(patch: DeepPartial<Config>): Config {
    this.config = merge(this.config, patch);
    const keys = Object.entries(patch).flatMap(([s, v]) => Object.keys(v as object).map((k) => `${s}.${k}`));
    for (const listener of this.listeners) listener(this.config, keys);
    return this.config;
  }
  onChange(listener: (next: Config, keys: string[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async save(): Promise<void> {}
}

/** Time moves only when somebody sleeps. */
export class FakeClock implements Clock {
  time = START;
  now(): number {
    return this.time;
  }
  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    signal?.throwIfAborted();
    this.time += ms;
  }
}

/** Grants at once, first come first served, unless held or `concurrency.tabs` slots are in flight. */
export class FakePolicy implements Policy {
  held = false;
  inFlight = 0;
  maxInFlight = 0;
  limit = 1;
  grants: SlotKind[] = [];
  sessions = 0;
  inputs: PolicyInput[] = [];
  current: PolicyState = { s: 'ready' };
  decide: (input: PolicyInput) => PolicyDecision = () => ({ action: 'continue' });
  resumeAllowed: ReturnType<Policy['canResume']> = { ok: true };
  #queue: (() => void)[] = [];

  acquireSlot(kind: SlotKind, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error('aborted'));
      const grant = (): void => {
        signal.removeEventListener('abort', abort);
        this.inFlight++;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        this.grants.push(kind);
        resolve();
      };
      const abort = (): void => {
        this.#queue = this.#queue.filter((g) => g !== grant);
        reject(new Error('aborted'));
      };
      signal.addEventListener('abort', abort, { once: true });
      this.#queue.push(grant);
      this.#pump();
    });
  }
  get waiting(): number {
    return this.#queue.length;
  }
  hold(): void {
    this.held = true;
    this.current = { s: 'waiting-gap', untilMs: START + 20_000 };
  }
  release(): void {
    this.held = false;
    this.current = { s: 'ready' };
    this.#pump();
  }
  #pump(): void {
    while (!this.held && this.inFlight < this.limit && this.#queue.length > 0) this.#queue.shift()?.();
  }
  report(input: PolicyInput): PolicyDecision {
    this.inputs.push(input);
    if (input.t === 'page-loaded') {
      this.inFlight = Math.max(0, this.inFlight - 1);
      setImmediate(() => this.#pump());
    }
    return this.decide(input);
  }
  state(): PolicyState {
    return this.current;
  }
  canResume(): ReturnType<Policy['canResume']> {
    return this.resumeAllowed;
  }
  reconfigure(cfg: Config): void {
    this.limit = cfg.concurrency.tabs;
    this.#pump();
  }
  startSession(): void {
    this.sessions++;
  }
}

export class FakeJournal implements Journal {
  events: JournalEvent[] = [];
  async append(e: JournalEvent): Promise<void> {
    this.events.push(structuredClone(e));
  }
  async *readAll(): AsyncIterable<JournalEvent> {
    yield* this.events.slice();
  }
}

export interface PageScript extends Partial<SerpAnalysis> {
  /** Hosts of the numbered results, in order. */
  hosts?: string[];
  navError?: string;
  httpStatus?: number;
  /** Never finish loading, like a process that is killed here. */
  hang?: boolean;
  /** Throw from analyse. */
  broken?: boolean;
  /** The browser goes away during this load. */
  disconnect?: boolean;
}

export function analysisOf(script: PageScript, start: number, keyword = 'k'): SerpAnalysis {
  const kind = script.kind ?? 'results';
  const extensionActive = script.extensionActive ?? true;
  const items: SerpItem[] =
    script.items ??
    (script.hosts ?? (kind === 'results' ? ['a.test', 'b.test'] : [])).map((host, index) => ({
      index,
      builtinRank: start + index + 1,
      extensionRank: extensionActive ? start + index + 1 : null,
      extensionHighlighted: extensionActive && (host === 'example.com' || host.endsWith('.example.com')),
      shownUrl: `https://${host} › page`,
      host,
      title: `Title ${host}`,
      text: host,
    }));
  return {
    kind,
    start,
    items,
    resultTitleCount: script.resultTitleCount ?? items.length,
    extensionActive: extensionActive && items.length > 0,
    nextPageHref:
      script.nextPageHref !== undefined
        ? script.nextPageHref
        : kind === 'results'
          ? `/search?q=${encodeURIComponent(keyword)}&start=${start + 10}&sa=N`
          : null,
    correctedQuery: script.correctedQuery ?? null,
  };
}

export const captcha: PageScript = { kind: 'captcha' };

export class FakeTab implements SearchTab {
  readonly id: string;
  readonly browser: FakeBrowser;
  page: SerpAnalysis = analysisOf({ kind: 'unexpected' }, 0);
  closed = false;
  broken = false;
  blocked: string[] = [];
  constructor(browser: FakeBrowser, id: string) {
    this.browser = browser;
    this.id = id;
  }
  async navigate(url: string, referrer?: string) {
    this.#alive();
    const params = new URL(url).searchParams;
    const keyword = params.get('q') as string;
    const start = Number(params.get('start') ?? 0);
    const page = start >= 10 ? 2 : 1;
    this.browser.navigations.push({ tab: this.id, keyword, page, url, referrer });
    this.browser.loading++;
    this.browser.maxLoading = Math.max(this.browser.maxLoading, this.browser.loading);
    await new Promise((resolve) => setImmediate(resolve));
    const queue = this.browser.script[keyword]?.[page - 1];
    const script: PageScript = (Array.isArray(queue) ? (queue.length > 1 ? queue.shift() : queue[0]) : queue) ?? {};
    if (script.hang) await new Promise(() => {});
    this.browser.loading--;
    if (script.disconnect) this.browser.disconnect();
    this.#alive();
    this.broken = script.broken ?? false;
    this.page = analysisOf(script, start, keyword);
    const sorry = script.kind === 'captcha' ? 'https://www.google.com/sorry/index?x=1' : url;
    return {
      finalUrl: sorry,
      httpStatus: script.httpStatus ?? 200,
      loadMs: 100,
      ...(script.navError && { error: script.navError }),
    };
  }
  async settle(): Promise<void> {
    this.#alive();
  }
  async analyse(): Promise<SerpAnalysis> {
    this.#alive();
    if (this.broken) throw new Error('analysis exploded');
    return structuredClone(this.page);
  }
  async decorate(d: Decoration): Promise<void> {
    this.browser.decorations.push(d);
  }
  async screenshot(path: string): Promise<void> {
    await writeFile(path, 'jpeg');
  }
  async setBlockedDomains(domains: string[]): Promise<void> {
    this.blocked = domains;
    this.browser.log.push(`block ${this.id} ${domains.join(',')}`);
  }
  cdp(): never {
    throw new Error('not used by the engine');
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  #alive(): void {
    if (this.closed) throw new Error('tab closed');
  }
}

export class FakeBrowser implements BrowserSession {
  /** Per keyword: [page 1, page 2]. An array is consumed one load at a time, its last entry repeating. */
  script: Record<string, (PageScript | PageScript[])[]> = {};
  log: string[] = [];
  navigations: { tab: string; keyword: string; page: number; url: string; referrer?: string }[] = [];
  decorations: Decoration[] = [];
  tabs: FakeTab[] = [];
  loading = 0;
  maxLoading = 0;
  extensionLoads = true;
  #disconnected = new Set<() => void>();
  #nextTab = 0;

  async launch(): Promise<LaunchResult> {
    this.log.push('launch');
    return {
      chromePath: '/chrome',
      chromeVersion: '158.0.0.0',
      extension: this.extensionLoads
        ? { loaded: true, id: 'x', version: '0.8.1' }
        : { loaded: false, id: null, version: null, error: 'no extension folder' },
    };
  }
  async setSiteList(domains: string[]): Promise<void> {
    this.log.push(`sites ${domains.join(',')}`);
  }
  async openTab(): Promise<FakeTab> {
    const tab = new FakeTab(this, `tab${++this.#nextTab}`);
    this.tabs.push(tab);
    return tab;
  }
  async relaunchHeaded(url: string): Promise<FakeTab> {
    this.log.push(`headed ${url}`);
    this.#closeTabs();
    const tab = await this.openTab();
    tab.page = analysisOf(captcha, 0);
    return tab;
  }
  async close(): Promise<void> {
    this.log.push('close');
    this.#closeTabs();
  }
  onDisconnected(listener: () => void): () => void {
    this.#disconnected.add(listener);
    return () => this.#disconnected.delete(listener);
  }
  disconnect(): void {
    this.#closeTabs();
    for (const listener of this.#disconnected) listener();
  }
  #closeTabs(): void {
    for (const tab of this.tabs) tab.closed = true;
  }
}

export class FakeBridge implements HandoffBridge {
  started: SearchTab[] = [];
  stopped = 0;
  /** What the "person" does once the live view is up. */
  onStart: (tab: FakeTab) => void = () => {};
  async start(tab: SearchTab): Promise<void> {
    this.started.push(tab);
    setImmediate(() => this.onStart(tab as FakeTab));
  }
  async stop(): Promise<void> {
    this.stopped++;
  }
}

/** The person solves it: the tab now shows the search's results page. */
export function solve(tab: FakeTab, script: PageScript = {}, start = 0): void {
  tab.page = analysisOf(script, start);
}

export class FakeChannel implements HandoffChannel {
  sent: HandoffServerMsg[] = [];
  #listeners = new Set<(m: HandoffClientMsg) => void>();
  send(msg: HandoffServerMsg): void {
    this.sent.push(msg);
  }
  onMessage(l: (m: HandoffClientMsg) => void): () => void {
    this.#listeners.add(l);
    return () => this.#listeners.delete(l);
  }
  receive(m: HandoffClientMsg): void {
    for (const listener of this.#listeners) listener(m);
  }
}

export const matchTarget: MatchTarget = (items, domain) =>
  items.find((i) => i.host === domain || i.host?.endsWith(`.${domain}`)) ?? null;

export function inputRow(row: number, keyword: string, domain: string | null = 'example.com'): InputRow {
  return { key: { sheet: 'Sheet1', row, keyword, domain }, url: `https://${domain}/`, existingRanking: null };
}

export async function harness(patch: DeepPartial<Config> = {}) {
  const runFolder = await mkdtemp(join(tmpdir(), 'rankcheck-engine-'));
  const deps = {
    browser: new FakeBrowser(),
    policy: new FakePolicy(),
    bridge: new FakeBridge(),
    channel: new FakeChannel(),
    journal: new FakeJournal(),
    config: new FakeConfig(patch),
    clock: new FakeClock(),
    matchTarget,
  };
  const engine = createEngine(deps);
  const finished: RowResult[] = [];
  engine.onRowFinished((r) => finished.push(r));
  const phases: string[] = [];
  engine.onStatus((s) => {
    if (phases.at(-1) !== s.phase) phases.push(s.phase);
  });
  return { ...deps, engine, finished, phases, runFolder };
}

/** Resolves with the first status that satisfies `test`. */
export function until(engine: Engine, test: (s: EngineStatus) => boolean, what = 'condition'): Promise<EngineStatus> {
  return new Promise((resolve, reject) => {
    const poll = (deadline: number): void => {
      const status = engine.status();
      if (test(status)) resolve(status);
      else if (Date.now() > deadline) reject(new Error(`timed out waiting for ${what}: ${JSON.stringify(status)}`));
      else setTimeout(poll, 2, deadline);
    };
    poll(Date.now() + 5000);
  });
}
