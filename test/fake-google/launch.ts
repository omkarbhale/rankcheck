// Starts the test Chrome. BrowserSession (WP4) launches its own; this is for tests that only need a browser.
import puppeteer, { type Browser } from 'puppeteer-core';

/**
 * A second guard behind the request interception: no host name resolves, so nothing the interception misses
 * (a service worker, a WebSocket) can leave the machine. Add it to any Chrome a test launches.
 */
export const OFFLINE_CHROME_ARG = '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1';

/** `skip` option for `test()`: false when a Chrome is configured, else the message to show. */
export const testChromeSkip = (): false | string =>
  process.env.RANKCHECK_TEST_CHROME
    ? false
    : 'RANKCHECK_TEST_CHROME is not set (path to Chrome or Chromium for browser tests)';

/** Unpacked copy of the real rank extension, if one was provided. It is not part of the repository. */
export const testExtensionPath = (): string | null => process.env.RANKCHECK_TEST_EXTENSION || null;

export async function launchTestChrome(options: { extensions?: string[] } = {}): Promise<Browser> {
  const executablePath = process.env.RANKCHECK_TEST_CHROME;
  if (!executablePath) throw new Error(String(testChromeSkip()));
  return puppeteer.launch({
    executablePath,
    headless: true,
    pipe: true,
    ...(options.extensions?.length ? { enableExtensions: options.extensions } : {}),
    args: ['--no-first-run', '--no-default-browser-check', '--window-size=1366,900', OFFLINE_CHROME_ARG],
  });
}
