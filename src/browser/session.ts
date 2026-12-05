// The headless worker Chrome: launch, extension load and seed, per-tab hygiene, the network guards and the
// page operations the engine needs.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, { TimeoutError } from 'puppeteer-core';
import type { Browser, CDPSession, HTTPRequest, HTTPResponse, Page, WebWorker } from 'puppeteer-core';
import type {
  BrowserSession,
  CdpSessionLike,
  Config,
  Decoration,
  ExtensionState,
  LaunchResult,
  NavOutcome,
  SearchTab,
  SerpAnalyseSource,
  SerpAnalysis,
  SerpDecorateSource,
  SerpPageScriptOptions,
} from '../contracts/index.ts';
import { chromeNotFoundMessage, discoverChrome } from './discover.ts';
import { readExtensionFolder } from './extension-source.ts';
import { isAllowedNavigation, normaliseDomain } from './guards.ts';
import { disablePreloading } from './prefs.ts';
import { RequestGuard } from './request-guard.ts';
import { userAgentOverride, type UserAgentOverride } from './user-agent.ts';

export interface BrowserSessionOptions {
  /** `SERP_ANALYSE_SOURCE` and `SERP_DECORATE_SOURCE` from src/serp. */
  analyseSource: SerpAnalyseSource;
  decorateSource: SerpDecorateSource;
  /** False keeps `relaunchHeaded` headless, so tests never open a window. */
  showWindow?: boolean;
  /**
   * Gets each browser this session starts, `relaunchHeaded` included, and is awaited before any navigation. This
   * is where an end-to-end test attaches the fake Google (`attachFakeGoogle`).
   */
  onBrowserLaunched?: (browser: Browser) => unknown;
}

/** How long the network must be silent to count as quiet. */
const NETWORK_IDLE_MS = 500;
const WORKER_TIMEOUT_MS = 10_000;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function ignoreTimeout(error: unknown): false {
  if (error instanceof TimeoutError) return false;
  throw error;
}

/** What a tab reads from its session. */
interface TabContext {
  cfg: Config;
  options: BrowserSessionOptions;
  extensionLoaded: boolean;
  /** Browser-wide, so every tab is covered from the moment it opens. */
  guard: RequestGuard;
}

class ChromeTab implements SearchTab {
  readonly id: string;
  readonly #context: TabContext;
  readonly #page: Page;
  #bridge!: CDPSession;

  constructor(id: string, page: Page, context: TabContext) {
    this.id = id;
    this.#page = page;
    this.#context = context;
  }

  async init(userAgent: UserAgentOverride | null, viewport: boolean): Promise<void> {
    const { chrome } = this.#context.cfg;
    if (userAgent) await this.#page.setUserAgent(userAgent);
    if (viewport) await this.#page.setViewport({ width: chrome.window_width, height: chrome.window_height });
    await this.#page.emulateFocusedPage(true);
    // The hand-off bridge's own session; request blocking is on the browser session, out of its reach.
    this.#bridge = await this.#page.createCDPSession();
  }

  async navigate(url: string, referrer?: string): Promise<NavOutcome> {
    const { cfg } = this.#context;
    if (!isAllowedNavigation(url, cfg.google.domain)) {
      throw new Error(`navigation outside the allowlist refused: ${url}`);
    }
    let httpStatus: number | null = null;
    let requested = url; // follows redirects, for a navigation that fails part way
    const isTopLevel = (request: HTTPRequest) =>
      request.isNavigationRequest() && request.frame() === this.#page.mainFrame();
    const onRequest = (request: HTTPRequest): void => {
      if (isTopLevel(request)) requested = request.url();
    };
    const onResponse = (response: HTTPResponse): void => {
      if (isTopLevel(response.request())) httpStatus = response.status();
    };
    this.#page.on('request', onRequest);
    this.#page.on('response', onResponse);
    const startedAt = performance.now();
    let error: string | undefined;
    try {
      await this.#page.goto(url, {
        waitUntil: 'load',
        timeout: cfg.serp.nav_timeout_ms,
        ...(referrer ? { referer: referrer } : {}),
      });
    } catch (caught) {
      error = messageOf(caught);
    } finally {
      this.#page.off('request', onRequest);
      this.#page.off('response', onResponse);
    }
    const loadMs = Math.round(performance.now() - startedAt);
    // After a failure the page may still show what it showed before, or Chrome's error page.
    const finalUrl = error === undefined ? this.#page.url() : requested;
    return { finalUrl, httpStatus, loadMs, ...(error === undefined ? {} : { error }) };
  }

  async settle(cfg: Config): Promise<void> {
    await this.#page
      .waitForNetworkIdle({ idleTime: NETWORK_IDLE_MS, timeout: Math.max(1, cfg.serp.settle_ms) })
      .catch(ignoreTimeout);
    // The extension numbers results pages only; waiting on a captcha or consent page would be for nothing.
    if (!this.#context.extensionLoaded || URL.parse(this.#page.url())?.pathname !== '/search') return;
    if (await this.#waitForNumbers(cfg)) return;
    // The extension numbers only on DOM mutations. Cause one that changes nothing visible and sends nothing.
    await this.#page.evaluate(() => {
      const nudge = document.createElement('div');
      nudge.hidden = true;
      document.body.appendChild(nudge);
      nudge.remove();
    });
    await this.#waitForNumbers(cfg);
  }

  async #waitForNumbers(cfg: Config): Promise<boolean> {
    return this.#page
      .waitForFunction(
        (selector: string) => Array.from(document.querySelectorAll(selector)).some((e) => e.hasAttribute('data-rank')),
        { timeout: Math.max(1, cfg.extension.wait_ms), polling: 100 },
        cfg.serp.result_selector,
      )
      .then(() => true, ignoreTimeout);
  }

  async analyse(opts: SerpPageScriptOptions): Promise<SerpAnalysis> {
    return (await this.#page.evaluate(
      `(${this.#context.options.analyseSource})(${JSON.stringify(opts)})`,
    )) as SerpAnalysis;
  }

  async decorate(d: Decoration): Promise<void> {
    await this.#page.evaluate(`(${this.#context.options.decorateSource})(${JSON.stringify(d)})`);
  }

  async screenshot(absPath: string, s: Config['screenshot']): Promise<void> {
    await mkdir(path.dirname(absPath), { recursive: true });
    await this.#page.screenshot({
      path: absPath as `${string}.${'jpeg' | 'png'}`,
      type: s.format,
      fullPage: s.full_page,
      ...(s.format === 'jpeg' ? { quality: s.quality } : {}),
    });
  }

  async setBlockedDomains(domains: string[]): Promise<void> {
    await this.#context.guard.set(this.id, domains);
  }

  cdp(): CdpSessionLike {
    const session = this.#bridge;
    return {
      send: (method, params) => session.send(method as any, params as any),
      on: (event, listener) => void session.on(event as any, listener),
      off: (event, listener) => void session.off(event as any, listener),
    };
  }

  async close(): Promise<void> {
    if (this.#page.isClosed()) return;
    await this.#page.close();
    await this.#context.guard.release(this.id).catch(() => {}); // the browser went with its last tab
  }
}

class ChromeSession implements BrowserSession {
  readonly #options: BrowserSessionOptions;
  readonly #disconnectListeners = new Set<() => void>();
  #browser: Browser | null = null;
  #context: TabContext | null = null;
  #chromePath = '';
  #userAgent: UserAgentOverride | null = null;
  #extensionId: string | null = null;
  #worker: WebWorker | null = null;
  #initialPageUsed = false;
  #tabCount = 0;
  /** Kept from one browser to the next, so a relaunched one is seeded and guarded like the one it replaces. */
  #siteList: string[] | null = null;
  #carriedDomains: string[] = [];

  constructor(options: BrowserSessionOptions) {
    this.#options = options;
  }

  async launch(cfg: Config): Promise<LaunchResult> {
    if (this.#browser) throw new Error('the browser is already running');
    const found = await discoverChrome(cfg.chrome.path);
    if (!found) throw new Error(chromeNotFoundMessage(cfg.chrome.path));
    this.#chromePath = found.path;
    return this.#start(cfg, cfg.chrome.headless);
  }

  async #start(cfg: Config, headless: boolean): Promise<LaunchResult> {
    const { profile_dir, disable_preloading, fix_user_agent, window_width, window_height, extra_args } = cfg.chrome;
    if (!profile_dir) throw new Error('chrome.profile_dir is empty');
    await mkdir(profile_dir, { recursive: true });
    if (disable_preloading) await disablePreloading(profile_dir);

    const browser = await puppeteer.launch({
      executablePath: this.#chromePath,
      headless,
      pipe: true,
      userDataDir: profile_dir,
      // Extensions are installed below rather than by passing their paths here: puppeteer-core 26 does not wait
      // for those installs, and a failed one would be an unhandled rejection.
      enableExtensions: true,
      defaultViewport: null,
      ignoreDefaultArgs: fix_user_agent ? ['--enable-automation'] : false,
      args: [
        ...(fix_user_agent ? ['--disable-blink-features=AutomationControlled'] : []),
        `--window-size=${window_width},${window_height}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--enable-unsafe-extension-debugging',
        ...extra_args,
      ],
      // The application owns signal handling; Chrome exits with the pipe if the process dies.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
    this.#browser = browser;
    this.#initialPageUsed = false;
    this.#worker = null;
    browser.on('disconnected', () => {
      if (this.#browser !== browser) return; // closed on purpose
      this.#carriedDomains = this.#context?.guard.domains ?? this.#carriedDomains;
      this.#browser = null;
      for (const listener of this.#disconnectListeners) listener();
    });

    try {
      await this.#options.onBrowserLaunched?.(browser);
      const guard = await RequestGuard.install(browser, cfg.google.domain, this.#carriedDomains);
      this.#userAgent = fix_user_agent ? await userAgentOverride(browser) : null;
      const extension = await this.#loadExtensions(browser, cfg);
      this.#extensionId = extension.id;
      this.#context = { cfg, options: this.#options, extensionLoaded: extension.loaded, guard };
      if (this.#siteList) await this.setSiteList(this.#siteList);
      const chromeVersion = (await browser.version()).replace(/^.*\//, '');
      return { chromePath: this.#chromePath, chromeVersion, extension };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** A failure to load is reported in the state, not thrown: `extension.required` is the engine's decision. */
  async #loadExtensions(browser: Browser, cfg: Config): Promise<ExtensionState> {
    let state: ExtensionState;
    try {
      await readExtensionFolder(cfg.extension.path);
      const { id, version } = await browser.installExtension(cfg.extension.path);
      state = { loaded: true, id, version };
      // Attach to the service worker now and keep it: an attached worker is not shut down when idle.
      await this.#serviceWorker(browser, id);
    } catch (error) {
      state = { loaded: false, id: null, version: null, error: messageOf(error) };
    }
    for (const extra of cfg.extension.extra_paths) {
      try {
        await browser.installExtension(extra);
      } catch (error) {
        const problem = `extra extension ${extra}: ${messageOf(error)}`;
        state.error = state.error ? `${state.error}; ${problem}` : problem;
      }
    }
    return state;
  }

  async #serviceWorker(browser: Browser, extensionId: string): Promise<WebWorker> {
    const prefix = `chrome-extension://${extensionId}/`;
    const target = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith(prefix), {
      timeout: WORKER_TIMEOUT_MS,
    });
    const worker = await target.worker();
    if (!worker) throw new Error('the extension has no service worker');
    this.#worker = worker;
    return worker;
  }

  async setSiteList(domains: string[]): Promise<void> {
    const browser = this.#running();
    this.#siteList = [...domains];
    const { cfg, extensionLoaded } = this.#context!;
    if (!cfg.extension.seed_site_list || !extensionLoaded) return;
    const hosts = [...new Set(domains.map(normaliseDomain).filter((host) => host !== null))];
    const items = {
      mysites: hosts.map((hostname) => ({ hostname, origin: `https://${hostname}` })),
      'counter-enabled': true,
      'highlighting-enabled': true,
    };
    const seed = (worker: WebWorker) =>
      worker.evaluate((values) => (globalThis as any).chrome.storage.sync.set(values), items);
    try {
      await seed(this.#worker ?? (await this.#serviceWorker(browser, this.#extensionId!)));
    } catch {
      await seed(await this.#serviceWorker(browser, this.#extensionId!)); // the worker was restarted
    }
  }

  async openTab(): Promise<SearchTab> {
    return this.#openTab(true);
  }

  async #openTab(viewport: boolean): Promise<SearchTab> {
    const browser = this.#running();
    // Use the tab Chrome starts with first, so a visible window holds no stray blank tab.
    let page: Page | undefined;
    if (!this.#initialPageUsed) {
      this.#initialPageUsed = true;
      page = (await browser.pages())[0];
    }
    page ??= await browser.newPage();
    const tab = new ChromeTab(`tab-${++this.#tabCount}`, page, this.#context!);
    await tab.init(this.#userAgent, viewport);
    return tab;
  }

  async relaunchHeaded(url: string): Promise<SearchTab> {
    const context = this.#context;
    if (!context) throw new Error('the browser was never launched');
    const { cfg } = context;
    if (!isAllowedNavigation(url, cfg.google.domain)) {
      throw new Error(`navigation outside the allowlist refused: ${url}`);
    }
    await this.close();
    await this.#start(cfg, this.#options.showWindow === false);
    // No viewport override: the person solves in this window, which may be smaller than the worker viewport.
    const tab = await this.#openTab(false);
    await tab.navigate(url);
    return tab;
  }

  async close(): Promise<void> {
    const browser = this.#browser;
    if (!browser) return;
    this.#carriedDomains = this.#context?.guard.domains ?? this.#carriedDomains;
    this.#browser = null;
    this.#worker = null;
    await browser.close();
  }

  onDisconnected(listener: () => void): () => void {
    this.#disconnectListeners.add(listener);
    return () => void this.#disconnectListeners.delete(listener);
  }

  #running(): Browser {
    if (!this.#browser) throw new Error('the browser is not running');
    return this.#browser;
  }
}

export function createBrowserSession(options: BrowserSessionOptions): BrowserSession {
  return new ChromeSession(options);
}
