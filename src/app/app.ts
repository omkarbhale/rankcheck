// The application: builds the real modules, hands them to the local server, and does what no module does on its own:
// the single instance, the app window, saving the filled workbook, history.csv, the found-rate watch, the log files
// and the shutdown.
import { existsSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Browser } from 'puppeteer-core';
import { chromeNotFoundMessage, createBrowserSession, discoverChrome, preflight } from '../browser/index.ts';
import { appDataDir, openConfigStore } from '../config/index.ts';
import type { BrowserSession, ConfigStore } from '../contracts/index.ts';
import { createEngine } from '../engine/engine.ts';
import { localTime } from '../engine/row.ts';
import { createHandoffBridge } from '../handoff/bridge.ts';
import { computeMetrics } from '../metrics/index.ts';
import { createPolicy } from '../policy/index.ts';
import { SERP_ANALYSE_SOURCE } from '../serp/analyse.page.ts';
import { SERP_DECORATE_SOURCE } from '../serp/decorate.page.ts';
import { matchTarget } from '../serp/match.ts';
import {
  type AppWindow,
  claimInstance,
  type LogEntry,
  openAppWindow,
  type OpenRun,
  type RankcheckServer,
  type ServerOptions,
  startServer,
} from '../server/index.ts';
import { workbookIO } from '../workbook/index.ts';
import { watchFoundRate } from './found-rate.ts';
import { historyWriter } from './history.ts';
import { saveWorkbook, type WorkbookSaver } from './saving.ts';
import { createSetup } from './setup.ts';

export const LOG_FILE = 'rankcheck.log';

export interface AppOptions {
  appVersion: string;
  /** The console. */
  print?(line: string): void;
  // The rest is for tests, which must not reach the internet or open a window.
  /** Gets every worker browser before it navigates anywhere. */
  onBrowserLaunched?(browser: Browser): unknown;
  wrapSession?(session: BrowserSession): BrowserSession;
  /** False keeps the captcha's "visible window" headless. */
  showWindow?: boolean;
  /** Further switches of the app window's Chrome. */
  windowArgs?: string[];
  /** The person's own Chrome profiles; null: none. */
  chromeUserData?: string | null;
}

export interface App {
  /** The window's address, with the token. */
  readonly url: string;
  readonly server: RankcheckServer;
  /** Stops the run, saves, closes everything and releases the lock. */
  shutdown(): Promise<void>;
  /** Resolves when the shutdown, asked for here or by the window, is complete. */
  readonly closed: Promise<void>;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The UI files: next to the bundle in a release, in the repository otherwise. */
function uiFolder(): string {
  const bundled = fileURLToPath(new URL('./ui', import.meta.url));
  if (existsSync(path.join(bundled, 'index.html'))) return bundled;
  return fileURLToPath(new URL('../../ui', import.meta.url));
}

/** Appends lines in order; a log that cannot be written never stops anything. */
function logWriter(): { write(file: string, line: string): void; idle(): Promise<unknown> } {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    write(file, line) {
      chain = chain
        .then(async () => {
          await mkdir(path.dirname(file), { recursive: true });
          await appendFile(file, line);
        })
        .catch(() => {});
    },
    idle: () => chain,
  };
}

/** Starts rankcheck. Null: it is already running, and that instance's window is coming forward. */
export async function startApp(options: AppOptions): Promise<App | null> {
  const print = options.print ?? ((line: string) => console.log(line));
  const appDir = appDataDir();
  const config: ConfigStore & { warnings?: readonly string[] } = await openConfigStore();
  const claim = await claimInstance(appDir);
  if (claim.running) return null;

  try {
    return await run(options, print, appDir, config, claim.lock);
  } catch (error) {
    await claim.lock.release().catch(() => {});
    throw error;
  }
}

async function run(
  options: AppOptions,
  print: (line: string) => void,
  appDir: string,
  config: ConfigStore & { warnings?: readonly string[] },
  lock: { publish(port: number, token: string): Promise<void>; release(): Promise<void> },
): Promise<App> {
  const logs = logWriter();
  const appLog = path.join(appDir, 'logs', LOG_FILE);
  let runFolder: string | null = null;
  const onLog = ({ at, level, text }: LogEntry): void => {
    const line = `${localTime(Date.parse(at))} ${level.toUpperCase().padEnd(5)} ${text}`;
    print(line);
    logs.write(appLog, `${line}\n`);
    if (runFolder) logs.write(path.join(runFolder, LOG_FILE), `${line}\n`);
  };

  let server!: RankcheckServer;
  const log = (level: LogEntry['level'], text: string): void => server.log(level, text);
  const warn = (text: string): void => log('warn', text);

  // One policy for the whole application: its captcha history and cooldowns outlive every run.
  const policy = createPolicy({ config: config.get() });
  const newSession = (): BrowserSession => {
    const session = createBrowserSession({
      analyseSource: SERP_ANALYSE_SOURCE,
      decorateSource: SERP_DECORATE_SOURCE,
      showWindow: options.showWindow,
      onBrowserLaunched: options.onBrowserLaunched,
    });
    return options.wrapSession?.(session) ?? session;
  };
  const newBridge = () => createHandoffBridge({ onError: (error) => warn(`live view: ${messageOf(error)}`) });
  const setup = createSetup({
    config,
    policy,
    bridge: newBridge(),
    createSession: newSession,
    chromeUserData: options.chromeUserData,
  });

  let appWindow: AppWindow | null = null;
  let shutdown!: () => Promise<void>;
  const serverOptions: ServerOptions = {
    config,
    workbook: workbookIO,
    createEngine: ({ journal, channel }) =>
      createEngine({
        browser: newSession(),
        policy,
        bridge: newBridge(),
        channel,
        journal,
        config,
        matchTarget,
      }),
    computeMetrics,
    async preflight(cfg) {
      // First-time setup: the extension comes from the person's own Chrome if it is there.
      await setup.copyIfMissing().then(
        (result) => result && log(result.ok ? 'info' : 'warn', result.message),
        (error) => warn(`could not copy the extension from Chrome: ${messageOf(error)}`),
      );
      return preflight(cfg);
    },
    setup,
    historyDir: appDir,
    appVersion: options.appVersion,
    uiDir: uiFolder(),
    focusWindow: async () => appWindow?.focus(),
    onQuit: () => shutdown(),
    onLog,
  };

  const wanted = config.get().ui.port;
  server = await startServer({ ...serverOptions, port: wanted }).catch((error: NodeJS.ErrnoException) => {
    if (!wanted || error.code !== 'EADDRINUSE') throw error;
    print(`Port ${wanted} (ui.port) is in use; picking another one.`);
    return startServer({ ...serverOptions, port: 0 });
  });

  // Banner notices, from more than one source at a time.
  const notices = new Map<string, string>();
  const showNotices = (): void => server.setNotice(notices.size ? [...notices.values()].join(' · ') : null);
  const notice = (key: string, text: string | null): void => {
    if (text === null) notices.delete(key);
    else {
      notices.set(key, text);
      log('warn', text);
    }
    showNotices();
  };

  const history = historyWriter({ dir: appDir, warn });
  const savers = new Map<string, WorkbookSaver>(); // by run folder
  let rate: Promise<(() => void) | void> = Promise.resolve();

  const dropSaved = async (folder: string, saver: WorkbookSaver): Promise<void> => {
    if (!(await saver.flush()) || savers.get(folder) !== saver) return;
    savers.delete(folder);
    await saver.close();
  };

  const opened = (opened: OpenRun): void => {
    runFolder = opened.runFolder;
    // An earlier run's saver stays only while its workbook still cannot be written.
    for (const [folder, saver] of savers) if (folder !== opened.runFolder) void dropSaved(folder, saver);
    const before = savers.get(opened.runFolder)?.close();
    savers.set(
      opened.runFolder,
      saveWorkbook({
        run: opened,
        workbook: workbookIO,
        output: () => config.get().output,
        notice: (text) => notice(`save:${opened.runFolder}`, text),
        warn,
        after: before,
      }),
    );
    history.watch(opened);
    void rate.then((off) => off?.());
    rate = config.get().canary.found_rate_watch
      ? watchFoundRate({
          run: opened,
          outputDir: config.get().output.dir,
          notice: (text) => notice('found-rate', text),
          warn,
        }).catch((error) => warn(`the found-rate watch could not start: ${messageOf(error)}`))
      : Promise.resolve();
    showNotices(); // a new run starts with an empty banner
    log('info', `run folder: ${opened.runFolder}`);
  };
  server.onRunOpened(opened);

  let done!: () => void;
  const closed = new Promise<void>((resolve) => (done = resolve));
  let closing: Promise<void> | null = null;
  shutdown = () => {
    closing ??= (async () => {
      const step = (what: string, work: () => unknown): Promise<unknown> =>
        Promise.resolve()
          .then(work)
          .catch((error) => warn(`${what}: ${messageOf(error)}`));
      await step('stopping the run', () => server.currentRun()?.engine.stop());
      await step('the found-rate watch', () => rate.then((off) => off?.()));
      await step('saving the workbook', () => Promise.all([...savers.values()].map((saver) => saver.close())));
      await step('history.csv', () => history.close());
      await step('closing the window', () => appWindow?.close());
      await step('closing the server', () => server.close());
      await step('the lock file', () => lock.release());
      await logs.idle();
      done();
    })();
    return closing;
  };

  for (const warning of config.warnings ?? []) warn(`config: ${warning}`);
  // Not written as an address: the page is useless without the token, which only the window's address carries.
  log('info', `rankcheck ${options.appVersion} is listening on port ${server.port}`);
  await lock.publish(server.port, server.token);

  const { ui, chrome } = config.get();
  if (ui.open_window) {
    try {
      const found = await discoverChrome(chrome.path);
      if (!found) throw new Error(chromeNotFoundMessage(chrome.path));
      appWindow = await openAppWindow({
        chromePath: found.path,
        url: server.url,
        profileDir: path.join(appDir, 'ui-profile'),
        notifications: ui.desktop_notifications,
        // The troubleshooting switches apply to both Chromes.
        extraArgs: [...chrome.extra_args, ...(options.windowArgs ?? [])],
        // Signals are the application's to handle, so that it can save before it exits.
        launch: (launchOptions) =>
          puppeteer.launch({ ...launchOptions, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }),
      });
    } catch (error) {
      warn(`the window could not open: ${messageOf(error)}`);
    }
  }
  if (appWindow) {
    print('rankcheck is open in its own window. Use that window, not a browser tab.');
    print('If you closed it, start rankcheck again (double-click "Start rankcheck") to bring it back.');
  } else {
    // The address carries the session token, so it is printed but never logged.
    print(`Open this address in a browser: ${server.url}`);
  }

  return { url: server.url, server, shutdown, closed };
}
