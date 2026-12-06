// The window in a real headless Chrome against the fake engine: every screen, and the app window itself. One file,
// so that only one Chrome runs at a time. Set RANKCHECK_UI_SHOTS=<folder> to also save a picture of each screen.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { OFFLINE_CHROME_ARG, testChromeSkip, launchTestChrome } from '../../test/fake-google/launch.ts';
import { openConfigStore } from '../config/index.ts';
import type { Journal, JournalEvent } from '../contracts/index.ts';
import { createHandoffBridge } from '../handoff/bridge.ts';
import { computeMetrics } from '../metrics/index.ts';
import { workbookIO } from '../workbook/index.ts';
import { startServer } from './server.ts';
import { FAKE_BUTTON, FAKE_PREFLIGHT, FakeEngine, fakeSetup, sampleWorkbook } from './testing.ts';
import { openAppWindow } from './window.ts';

async function application(options: { stepMs: number; attentionAt: number | null }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'rankcheck-ui-'));
  const config = await openConfigStore({ path: path.join(dir, 'config.toml') });
  config.update({ output: { dir: path.join(dir, 'runs') } }, 'file');
  await writeFile(
    path.join(dir, 'history.csv'),
    'start,end,rows,page_loads,captchas,captchas_per_100,rows_per_min,gap_min_s,gap_max_s\n' +
      '2026-12-03T09:00:00Z,2026-12-03T12:10:00Z,310,455,1,0.2,1.6,12,30\n' +
      '2026-12-04T09:05:00Z,2026-12-04T11:40:00Z,330,470,3,0.6,2.1,8,20\n',
  );
  const bridge = createHandoffBridge();
  const engines: FakeEngine[] = [];
  const setup = fakeSetup({ bridge });
  let quit = false;
  const server = await startServer({
    config,
    workbook: workbookIO,
    createEngine: (context) => {
      engines.push(new FakeEngine(context, { bridge, ...options }));
      return engines.at(-1)!;
    },
    computeMetrics,
    preflight: async () => FAKE_PREFLIGHT,
    setup: setup.actions,
    historyDir: dir,
    appVersion: 'test',
    openFolder: async () => {},
    onQuit: () => void (quit = true),
  });
  return { dir, config, server, engines, setup, quit: () => quit };
}

/** An earlier session of the same run, an hour ago, with a break, a pause and a captcha, for the chart. */
async function earlierSession(journal: Journal): Promise<void> {
  const start = Date.now() - 60 * 60_000;
  const write = (second: number, body: object) =>
    journal.append({ at: new Date(start + second * 1000).toISOString(), ...body } as JournalEvent);
  const config = { pacing: { min_gap_s: 12, max_gap_s: 30 }, concurrency: { tabs: 1 }, captcha: {} };
  await write(0, { t: 'session-started', sessionId: 'earlier', config, chromeVersion: '158', extension: {} });
  await write(0, { t: 'run-state', state: 'running', by: 'user' });
  for (let second = 5; second < 30 * 60; second += 21) {
    if (second >= 8 * 60 && second < 13 * 60) continue; // the break
    if (second >= 20 * 60 && second < 24 * 60) continue; // paused
    const kind = second > 17 * 60 && second < 17 * 60 + 22 ? 'captcha' : 'results';
    const page = { rowId: null, page: 1, kind, loadMs: 900, numberedCount: 9, extensionActive: true, slot: 'page1' };
    await write(second, { t: 'page-loaded', ...page });
    if (second < 8 * 60 && second + 21 >= 8 * 60) {
      await write(8 * 60, { t: 'policy', state: { s: 'break', untilMs: start + 13 * 60_000 } });
    }
    if (second < 20 * 60 && second + 21 >= 20 * 60) {
      await write(20 * 60, { t: 'run-state', state: 'paused', by: 'user' });
      await write(24 * 60, { t: 'run-state', state: 'running', by: 'user' });
    }
  }
  await write(30 * 60, { t: 'run-state', state: 'stopped', by: 'user' });
  await write(30 * 60, { t: 'session-ended' });
}

const text = (page: Page, selector: string): Promise<string> =>
  page.$eval(selector, (element) => element.textContent ?? '');

const waitText = (page: Page, selector: string, pattern: RegExp) =>
  page.waitForFunction(
    (s, source) => new RegExp(source).test(document.querySelector(s)?.textContent ?? ''),
    { timeout: 20_000 },
    selector,
    pattern.source,
  );

const visible = (page: Page, selector: string) => page.waitForSelector(selector, { visible: true, timeout: 20_000 });

async function picture(page: Page, name: string, fullPage = false): Promise<void> {
  const folder = process.env.RANKCHECK_UI_SHOTS;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  await page.screenshot({ path: path.join(folder, `${name}.jpg`) as `${string}.jpg`, quality: 70, fullPage });
}

/** Where the fake page's button is on a live view's canvas. */
const onFrame = (page: Page, selector: string) =>
  page.$eval(
    selector,
    (element, button) => {
      const box = element.getBoundingClientRect();
      const scale = Math.min(element.clientWidth / 800, element.clientHeight / 500);
      const left = box.left + element.clientLeft + (element.clientWidth - 800 * scale) / 2;
      const top = box.top + element.clientTop + (element.clientHeight - 500 * scale) / 2;
      return { x: left + (button.x + button.width / 2) * scale, y: top + (button.y + button.height / 2) * scale };
    },
    FAKE_BUTTON,
  );

test(
  'every screen works in Chrome against the fake engine',
  { skip: testChromeSkip(), timeout: 120_000 },
  async (t) => {
    const app = await application({ stepMs: 150, attentionAt: 12 });
    const browser: Browser = await launchTestChrome();
    t.after(async () => {
      await browser.close();
      await app.engines.at(-1)?.stop();
      await app.server.close();
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 860 });
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(String(error)));
    page.on('console', (message) => {
      // The rejected settings below are meant to be rejected.
      if (message.type() === 'error' && !/status of 400/.test(message.text())) problems.push(message.text());
    });

    // Load a workbook
    await page.goto(app.server.url);
    await waitText(page, '#banner', /Load a workbook to begin/);
    await picture(page, '1-load');
    // Put into the file input from inside the page: a snap Chromium cannot read the test's temporary folder.
    const workbook = Buffer.from(await sampleWorkbook(800)).toString('base64');
    await page.$eval(
      'input#file',
      (input, base64) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], 'keywords-demo.xlsx'));
        (input as HTMLInputElement).files = transfer.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      },
      workbook,
    );

    // Confirm the mapping, with a preview and the estimate
    await visible(page, '#confirm');
    await waitText(page, '#summary', /800, 800 to search.*example\.com \(800\).*about \d+ h/);
    assert.equal(await text(page, '#head-keyword'), 'A: Keyword');
    assert.equal(await page.$$eval('#preview tbody tr', (rows) => rows.length), 8);
    await picture(page, '2-confirm');
    await page.click('#create');

    // Run
    await visible(page, '#run');
    await waitText(page, '#run-title', /keywords-demo\.xlsx · Sheet1 · 800 rows · domain example\.com/);
    await waitText(page, '#banner', /Ready to start/);
    // Virtualised: 800 rows, only those in view in the document.
    assert.equal(await page.$eval('#rows', (table) => table.getAttribute('aria-rowcount')), '801');
    assert.ok((await page.$$eval('#rows tbody tr', (rows) => rows.length)) < 50);
    await earlierSession(app.server.currentRun()!.journal);
    await page.focus('#start'); // by keyboard
    await page.keyboard.press('Enter');
    await waitText(page, '#counts', /[1-9]\d* \/ 800/);

    // Attention: the real bridge and the real live view, solved with a click
    await visible(page, 'dialog#attention[open]');
    await waitText(page, '#banner', /Waiting for you \(captcha\)/);
    await visible(page, '#attention-view canvas[data-handoff-state="live"]');
    await page.waitForFunction(() => document.title !== 'rankcheck'); // the title flashes
    await page.keyboard.press('Escape'); // must not hide a waiting request
    assert.ok(await page.$('dialog#attention[open]'));
    await picture(page, '4-attention');
    const point = await onFrame(page, '#attention-view canvas');
    await page.mouse.click(point.x, point.y);
    await page.waitForFunction(() => !document.querySelector('dialog#attention')!.hasAttribute('open'));
    await page.waitForFunction(() => document.title === 'rankcheck');

    await waitText(page, '#counts', /(1[6-9]|[2-9]\d) \/ 800/);
    await waitText(page, '#log', /row 2 "running shoes 1" found at 1 \(page 1\)/);

    // Filter and screenshot viewer
    await page.select('#filter', 'FOUND');
    await visible(page, '#rows button.link');
    assert.ok(
      await page.$$eval('#rows td.status-FOUND, #rows td.status-FAILED', (cells) =>
        cells.every((cell) => cell.className === 'status-FOUND'),
      ),
    );
    await page.$eval('#grid', (grid) => (grid.scrollTop = 0));
    await page.click('#rows tr[aria-rowindex="2"] button.link');
    await visible(page, 'dialog#viewer[open]');
    await page.waitForFunction(
      () => (document.querySelector('#viewer-image') as HTMLImageElement).naturalWidth === 800,
    );
    await picture(page, '5-viewer');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog#viewer')!.hasAttribute('open'));
    await page.select('#filter', '');

    // Pause, then the settings: only live ones while the run is active
    await page.click('#pause');
    await waitText(page, '#banner', /Paused by you/);
    await page.click('nav button[data-screen="settings"]');
    await visible(page, '#set-pacing\\.min_gap_s');
    const disabled = (id: string) => page.$eval(id, (element) => (element as HTMLInputElement).disabled);
    assert.equal(await disabled('#set-google\\.domain'), true);
    assert.equal(await disabled('#set-pacing\\.min_gap_s'), false);
    const set = (id: string, value: string) =>
      page.$eval(
        id,
        (element, v) => {
          (element as HTMLInputElement).value = v;
          element.dispatchEvent(new Event('input', { bubbles: true }));
        },
        value,
      );
    await set('#set-pacing\\.min_gap_s', '99');
    await page.click('button[form="settings"]');
    await waitText(page, '#error-pacing\\.min_gap_s', /must not be greater than/);
    await set('#set-pacing\\.min_gap_s', '8');
    await page.click('button[form="settings"]');
    await waitText(page, '#settings-status', /Saved/);
    assert.equal(app.config.get().pacing.min_gap_s, 8);
    assert.match(await readFile(path.join(app.dir, 'config.toml'), 'utf8'), /^min_gap_s = 8$/m);
    await page.evaluate(() => window.scrollTo(0, 0));
    await picture(page, '7-settings');

    // Metrics
    await page.click('nav button[data-screen="metrics"]');
    await visible(page, '#chart svg rect.bar');
    assert.equal(await page.$$eval('#tiles li', (tiles) => tiles.length), 6);
    assert.ok(await page.$('#chart svg path.captcha'));
    assert.ok(await page.$('#chart svg rect.band-break'));
    assert.ok(await page.$('#chart svg rect.band-paused'));
    await waitText(page, '#health', /Gap between searches/);
    assert.equal(await page.$$eval('#history tbody tr', (rows) => rows.length), 2);
    await picture(page, '6-metrics', true);
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await picture(page, '9-metrics-dark');
    await page.emulateMediaFeatures([]);

    // Setup check
    await page.click('nav button[data-screen="setup"]');
    await visible(page, '#checks li');
    assert.equal(await page.$$eval('#checks li', (items) => items.length), FAKE_PREFLIGHT.length + 1);
    await waitText(page, '#checks', /Rank extension.*Notifications/);
    await picture(page, '8-setup');
    // The actions wait for the run to be over.
    await waitText(page, '#extension-info', /no extension in ext yet\. Your Chrome has version 0\.8\.1/);
    assert.equal(await disabled('#extension-copy'), true);
    assert.equal(await disabled('#consent-open'), true);

    // Resume, stop, quit
    await page.click('nav button[data-screen="run"]');
    await page.click('#resume');
    await waitText(page, '#banner', /Running/);
    // Coming back to the Run screen brings the estimate up to date.
    await page.click('nav button[data-screen="metrics"]');
    await page.click('nav button[data-screen="run"]');
    await waitText(page, '#counts', /about .+ left/);
    // The log still shows its newest line, though lines arrived while it was hidden.
    await page.waitForFunction(() => {
      const log = document.querySelector('#log')!;
      return log.scrollHeight - log.scrollTop - log.clientHeight < 8;
    });
    // And the table has caught up with the current row.
    await page.waitForFunction(() => {
      const row = document.querySelector('#rows tr.active')?.getBoundingClientRect();
      const grid = document.querySelector('#grid')!.getBoundingClientRect();
      return row !== undefined && row.top >= grid.top && row.bottom <= grid.bottom;
    });
    await picture(page, '3-run');
    await page.click('#open-folder');
    await page.click('#stop');
    await waitText(page, '#banner', /Stopped/);

    // Setup actions: one that answers at once, a refused folder, and the consent page answered in the live view
    await page.click('nav button[data-screen="setup"]');
    await page.waitForSelector('#extension-copy:not([disabled])');
    await page.click('#extension-copy');
    await waitText(page, '#setup-result', /did copy/);
    await page.waitForSelector('#consent-open:not([disabled])');
    await page.type('#extension-folder', 'C:\\nowhere');
    await page.click('#extension-use');
    await waitText(page, '#setup-result', /not an unpacked extension: C:\\nowhere/);
    await page.waitForSelector('#consent-open:not([disabled])');
    await page.click('#consent-open');
    await visible(page, '#consent-view canvas[data-handoff-state="live"]');
    await page.$eval('#consent-view canvas', (canvas) => canvas.scrollIntoView({ block: 'center' }));
    await picture(page, '10-consent');
    const accept = await onFrame(page, '#consent-view canvas');
    await page.mouse.click(accept.x, accept.y);
    await waitText(page, '#setup-result', /Answered/);
    await page.waitForFunction(() => !document.querySelector('#consent-view canvas'));
    page.once('dialog', (dialog) => void dialog.accept());
    await page.waitForSelector('#profile-reset:not([disabled])');
    await page.click('#profile-reset');
    await waitText(page, '#setup-result', /did reset/);
    assert.deepEqual(app.setup.calls, ['copy', 'reset']);
    await page.click('nav button[data-screen="run"]');
    assert.deepEqual(
      app.engines[0]!.calls.filter((call) => call !== 'open'),
      ['start', 'pause', 'resume', 'stop'],
    );
    page.once('dialog', (dialog) => void dialog.accept());
    await page.click('#quit');
    await visible(page, '#stopped');
    assert.ok(app.quit());
    assert.deepEqual(problems, []);
  },
);

// Issue #16: the console shows the port, so people paste 127.0.0.1:<port> into an ordinary tab. That page has no token.
test(
  'an address without the token, or with an old one, says how to get back in and offers no controls',
  { skip: testChromeSkip(), timeout: 60_000 },
  async (t) => {
    const app = await application({ stepMs: 1000, attentionAt: null });
    const browser: Browser = await launchTestChrome();
    t.after(async () => {
      await browser.close();
      await app.server.close();
    });
    const origin = `http://127.0.0.1:${app.server.port}`;
    for (const [address, reason] of [
      [`${origin}/`, /no access key/],
      [`${origin}/#`, /no access key/],
      [`${origin}/#${app.server.token}x`, /not the one rankcheck is using now/],
    ] as const) {
      const page = await browser.newPage();
      const problems: string[] = [];
      page.on('pageerror', (error) => problems.push(String(error)));
      const calls: string[] = [];
      page.on('request', (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.startsWith('/api/') || pathname === '/ws') calls.push(pathname);
      });
      await page.goto(address);
      await visible(page, '#no-access');
      assert.match(await text(page, '#no-access-reason'), reason, address);
      assert.match(await text(page, '#no-access'), /double-click Start rankcheck again/, address);
      await picture(page, address.endsWith('x') ? '9-old-token' : '9-no-token');
      // Nothing of the app is left: no screens, no buttons, no error banner.
      assert.equal(await page.$('nav, main, header, #quit, #toast, button'), null, address);
      assert.equal(await page.title(), 'rankcheck');
      // Give a stray timer or reconnect the time to show itself.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.deepEqual(problems, [], address);
      // A token that never came is asked about nothing. An old one is refused at once, then not asked again.
      assert.ok(calls.length <= (address.endsWith('x') ? 1 : 0), `${address} called ${calls.join(', ')}`);
      assert.equal(app.quit(), false);
      await page.close();
    }

    // The token still protects the API: the page above is the only change.
    const refused = await fetch(`${origin}/api/state`);
    assert.equal(refused.status, 401);
    // And the real address, with the token, still opens the app.
    const page = await browser.newPage();
    await page.goto(app.server.url);
    await waitText(page, '#banner', /Load a workbook to begin/);
    assert.equal(await page.$eval('#no-access', (element) => (element as HTMLElement).hidden), true);
  },
);

test(
  'the app window opens, takes notifications, comes forward and reopens',
  { skip: testChromeSkip(), timeout: 60_000 },
  async (t) => {
    const app = await application({ stepMs: 1000, attentionAt: null });
    const launched: Browser[] = [];
    const window = await openAppWindow({
      chromePath: process.env.RANKCHECK_TEST_CHROME!,
      url: app.server.url,
      profileDir: path.join(app.dir, 'ui-profile'),
      notifications: true,
      extraArgs: ['--headless=new', OFFLINE_CHROME_ARG],
      launch: async (options) => {
        launched.push(await puppeteer.launch(options));
        return launched.at(-1)!;
      },
    });
    t.after(async () => {
      await window.close();
      await app.server.close();
    });
    // By the target's address, as window.ts does.
    const appPage = async () => {
      const targets = launched.at(-1)!.targets();
      const found = targets.find((t) => t.type() === 'page' && t.url().startsWith('http://127.0.0.1'));
      assert.ok(found, `no app page among ${JSON.stringify(targets.map((t) => [t.type(), t.url()]))}`);
      return (await found.page())!;
    };
    const page = await appPage();
    await waitText(page, '#banner', /Load a workbook to begin/);
    assert.equal(await page.evaluate(() => Notification.permission), 'granted');
    assert.ok(window.isOpen());
    await window.focus();
    assert.equal(launched.length, 1);

    // The app's page is closed; the next focus opens a new window. (A headed Chrome also exits with its last
    // window, which a headless one does not.)
    await page.close();
    await window.focus();
    assert.equal(launched.length, 2);
    await waitText(await appPage(), '#banner', /Load a workbook to begin/);
  },
);
