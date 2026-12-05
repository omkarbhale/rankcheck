// The application as the end-to-end tests run it, in a process of its own so that it can be killed: the real app,
// with every worker browser answered by the fake Google, and a note of what each page showed when it was captured.
import { appendFileSync } from 'node:fs';
import { startApp } from '../../src/app/app.ts';
import type { BrowserSession, SearchTab } from '../../src/contracts/index.ts';
import { attachFakeGoogle } from '../fake-google/index.ts';

const shots = process.env.E2E_SHOTS!; // one JSON line per screenshot

/** The `data-rank` of every result on the page, in order, as the screenshot is about to show them. */
const BADGES = `[...document.querySelectorAll('div[jscontroller="SC7lYd"]')].map((e) => e.getAttribute('data-rank'))`;

function recording(tab: SearchTab): SearchTab {
  const screenshot = tab.screenshot.bind(tab);
  tab.screenshot = async (file, settings) => {
    const reply = await tab.cdp().send('Runtime.evaluate', { expression: BADGES, returnByValue: true });
    appendFileSync(shots, `${JSON.stringify({ file, badges: reply.result.value })}\n`);
    await screenshot(file, settings);
  };
  return tab;
}

function wrapSession(session: BrowserSession): BrowserSession {
  const openTab = session.openTab.bind(session);
  session.openTab = async () => recording(await openTab());
  return session;
}

const app = await startApp({
  appVersion: 'e2e',
  showWindow: false,
  chromeUserData: null,
  wrapSession,
  async onBrowserLaunched(browser) {
    process.send!({ browserPid: browser.process()?.pid });
    await attachFakeGoogle(browser);
  },
});
if (!app) throw new Error('another instance holds this LOCALAPPDATA');
process.send!({ url: app.url });
await app.closed;
process.exit(0);
