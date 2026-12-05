// The app window, a normal Chrome in --app mode on its own small profile, held over a pipe only to bring it
// forward; and the single-instance lock file that lets a second start find the first one.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';

export interface AppWindowOptions {
  chromePath: string;
  /** The server's url, with the token in the fragment. */
  url: string;
  /** `%LOCALAPPDATA%\rankcheck\ui-profile`. */
  profileDir: string;
  /** Grant the page its desktop notifications. */
  notifications?: boolean;
  /** Further switches, e.g. `--headless=new` in tests. */
  extraArgs?: string[];
  /** Replaced by tests, to get at the browser. */
  launch?: typeof puppeteer.launch;
}

export interface AppWindow {
  /** Brings the window forward; opens a new one if the person closed it. */
  focus(): Promise<void>;
  isOpen(): boolean;
  close(): Promise<void>;
}

export const appWindowArgs = ({ url, profileDir, extraArgs = [] }: AppWindowOptions): string[] => [
  `--app=${url}`,
  `--user-data-dir=${profileDir}`,
  '--window-size=1280,860',
  '--no-first-run',
  '--no-default-browser-check',
  // Closing the window ends this Chrome, so that it can be opened again.
  '--disable-background-mode',
  // The attention sound must play without a click first.
  '--autoplay-policy=no-user-gesture-required',
  ...extraArgs,
];

export async function openAppWindow(options: AppWindowOptions): Promise<AppWindow> {
  const origin = new URL(options.url).origin;
  let browser: Browser | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const open = async (): Promise<Browser> => {
    const launched = await (options.launch ?? ((o) => puppeteer.launch(o)))({
      executablePath: options.chromePath,
      pipe: true,
      defaultViewport: null,
      // Puppeteer's defaults are for automation (no extensions, an "automated" bar); this is the person's window.
      ignoreDefaultArgs: true,
      args: appWindowArgs(options),
    });
    launched.once('disconnected', () => {
      if (browser === launched) browser = null;
    });
    // Chrome on Windows can answer before the --app page is there. Without waiting, there would be nothing to bring
    // forward yet, and a focus() at that moment would start over. A page that never comes is left to the next focus().
    await launched
      .waitForTarget((target) => target.type() === 'page' && target.url().startsWith(origin), { timeout: 15_000 })
      .catch(() => {});
    // The port differs on every start, so the browser would ask again every time. Not worth failing over.
    if (options.notifications) {
      await launched
        .defaultBrowserContext()
        .setPermission(origin, { permission: { name: 'notifications' }, state: 'granted' })
        .catch(() => {});
    }
    browser = launched;
    return launched;
  };

  // Found by the target's address: on Windows a Page can still say "" when its target already has the address.
  const appPage = async (of: Browser): Promise<Page | null> => {
    const target = of.targets().find((t) => t.type() === 'page' && t.url().startsWith(origin));
    // A Chrome that is just going away has no page to give.
    return (await target?.page().catch(() => null)) ?? null;
  };

  const bringForward = async (): Promise<void> => {
    if (!browser) {
      await open();
      return;
    }
    const page = await appPage(browser);
    if (!page) {
      // The app's page is gone but Chrome is not: start over.
      await browser.close().catch(() => {});
      await open();
      return;
    }
    const session = await page.createCDPSession();
    try {
      const { windowId, bounds } = await session.send('Browser.getWindowForTarget');
      // Only a minimised window is changed: setting 'normal' would also un-maximise one.
      if (bounds.windowState === 'minimized') {
        await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      }
      await page.bringToFront();
    } finally {
      await session.detach().catch(() => {});
    }
  };

  await mkdir(options.profileDir, { recursive: true });
  await open();

  return {
    focus() {
      const done = queue.then(bringForward);
      queue = done.catch(() => {});
      return done;
    },
    isOpen: () => browser !== null,
    async close() {
      await queue;
      const closing = browser;
      browser = null;
      await closing?.close().catch(() => {});
    },
  };
}

// ---- Single instance ----

export const LOCK_FILE = 'rankcheck.lock';

export interface LockInfo {
  port: number; // 0 while the first instance is still starting
  token: string;
  pid: number;
}

export interface InstanceLock {
  /** Records where this instance listens, for a second start. */
  publish(port: number, token: string): Promise<void>;
  release(): Promise<void>;
}

export type Claim = { running: true; info: LockInfo } | { running: false; lock: InstanceLock };

export interface ClaimOptions {
  /** How long another instance may take to start listening before its lock counts as stale. */
  startingMs?: number;
  /** How long it may take to answer. */
  answerMs?: number;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const readLock = async (file: string): Promise<{ text: string; info: LockInfo | null } | null> => {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const info = JSON.parse(text) as LockInfo;
    const valid = Number.isInteger(info?.port) && typeof info.token === 'string' && Number.isInteger(info.pid);
    return { text, info: valid ? info : null };
  } catch {
    return { text, info: null }; // being written, or damaged
  }
};

/** Asks the instance in the lock file to come forward. False when no rankcheck answers there. */
async function focusExisting({ port, token }: LockInfo, answerMs: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/focus`, {
      method: 'POST',
      headers: { 'x-rankcheck-token': token },
      signal: AbortSignal.timeout(answerMs),
    });
    await response.arrayBuffer();
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Takes `<dir>/rankcheck.lock`, or, when another instance holds it and answers, brings that one's window forward
 * and returns `running`. A lock left behind by a crash is replaced.
 */
export async function claimInstance(dir: string, options: ClaimOptions = {}): Promise<Claim> {
  const { startingMs = 15_000, answerMs = 30_000 } = options;
  const file = path.join(dir, LOCK_FILE);
  const content = (info: LockInfo) => `${JSON.stringify(info)}\n`;
  await mkdir(dir, { recursive: true });
  const deadline = Date.now() + startingMs;
  for (;;) {
    try {
      await writeFile(file, content({ port: 0, token: '', pid: process.pid }), { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const held = await readLock(file);
    if (!held) continue;
    const { info } = held;
    if (info && info.port > 0) {
      if (await focusExisting(info, answerMs)) return { running: true, info };
    } else if (Date.now() < deadline && (!info || alive(info.pid))) {
      await delay(100);
      continue;
    }
    // Stale. Remove it unless it has changed meanwhile, then try to take it.
    if ((await readLock(file))?.text === held.text) await rm(file, { force: true });
  }

  const mine = async () => (await readLock(file))?.info?.pid === process.pid;
  return {
    running: false,
    lock: {
      async publish(port, token) {
        await writeFile(file, content({ port, token, pid: process.pid }), { mode: 0o600 });
      },
      async release() {
        if (await mine()) await rm(file, { force: true });
      },
    },
  };
}
