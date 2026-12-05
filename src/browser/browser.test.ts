// Everything of this folder that needs a real Chrome, in one file so that only one of its browsers runs at a time.
// Searches are answered by the fake Google of test/fake-google. The request guard is tested without it, because
// the fake's per-page interception answers a request before the browser-wide guard sees it.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test, { describe } from 'node:test';
import {
  attachFakeGoogle,
  CAPTCHA_TARGETS,
  testChromeSkip,
  testExtensionPath,
  type FakeGoogle,
} from '../../test/fake-google/index.ts';
import type { BrowserSession, Config, SearchTab, SerpAnalysis } from '../contracts/index.ts';
import { SERP_ANALYSE_SOURCE } from '../serp/analyse.page.ts';
import { SERP_DECORATE_SOURCE } from '../serp/decorate.page.ts';
import { FIXTURE_RESULT_SELECTOR, PREFLIGHT_HTML, servePage } from './offline-page.ts';
import { preflight } from './preflight.ts';
import { readPreloadingPref } from './prefs.ts';
import { createBrowserSession, type BrowserSessionOptions } from './session.ts';
import { evaluate, removeTempDir, tempDir, testConfig } from './testing.ts';

const skip = testChromeSkip();
const realExtension = testExtensionPath();

const sources: BrowserSessionOptions = {
  analyseSource: SERP_ANALYSE_SOURCE,
  decorateSource: SERP_DECORATE_SOURCE,
  showWindow: false,
};

const search = (query: string, start?: number): string =>
  `https://www.google.com/search?q=${query}${start === undefined ? '' : `&start=${start}`}`;

const analyse = (tab: SearchTab, cfg: Config): Promise<SerpAnalysis> =>
  tab.analyse({
    resultSelector: cfg.serp.result_selector,
    startParam: cfg.serp.start_param,
    nextLinkSelector: cfg.serp.next_link_selector,
  });

async function visit(tab: SearchTab, url: string, cfg: Config, referrer?: string): Promise<SerpAnalysis> {
  const nav = await tab.navigate(url, referrer);
  assert.equal(nav.error, undefined);
  await tab.settle(cfg);
  return analyse(tab, cfg);
}

const extensionRanks = async (tab: SearchTab, cfg: Config) =>
  (await analyse(tab, cfg)).items.map((item) => item.extensionRank);

async function waitFor(done: () => unknown): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await done()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(await done(), 'timed out');
}

/** A session whose every browser, replacements included, talks to the fake Google. */
function fakedSession(): { session: BrowserSession; fake: () => FakeGoogle } {
  let current: FakeGoogle;
  const session = createBrowserSession({
    ...sources,
    onBrowserLaunched: async (browser) => {
      current = await attachFakeGoogle(browser);
    },
  });
  return { session, fake: () => current };
}

describe('worker browser', { skip, timeout: 600_000 }, () => {
  let dir: string;
  let cfg: Config;
  let session: BrowserSession;
  let fake: () => FakeGoogle;
  let tab: SearchTab;
  let disconnects = 0;

  test.before(async () => {
    dir = await tempDir();
    cfg = testConfig(dir);
    ({ session, fake } = fakedSession());
    session.onDisconnected(() => disconnects++);
  });

  test.after(async () => {
    await session.close();
    await removeTempDir(dir);
  });

  test('launches headless with the test extension loaded', async () => {
    const launched = await session.launch(cfg);
    assert.equal(launched.chromePath, cfg.chrome.path);
    assert.match(launched.chromeVersion, /^\d+\.\d+/);
    assert.equal(launched.extension.error, undefined);
    assert.equal(launched.extension.loaded, true);
    assert.equal(launched.extension.version, '1.0.0');
    assert.match(launched.extension.id!, /^[a-p]{32}$/);
    await assert.rejects(session.launch(cfg), /already running/);
    tab = await session.openTab();
  });

  test('looks like a normal Chrome', async () => {
    const sent: Record<string, string>[] = [];
    const cdp = tab.cdp();
    const onSent = (e: { request: { url: string; headers: Record<string, string> } }) => {
      if (e.request.url === search('found-p1', 10)) sent.push(e.request.headers);
    };
    await cdp.send('Network.enable');
    cdp.on('Network.requestWillBeSent', onSent);
    await visit(tab, search('found-p1', 10), cfg, search('found-p1'));
    cdp.off('Network.requestWillBeSent', onSent);
    await cdp.send('Network.disable');

    assert.match(sent[0]!['User-Agent']!, / Chrome\/\d/);
    assert.doesNotMatch(sent[0]!['User-Agent']!, /Headless/);
    assert.equal(sent[0]!['Referer'], search('found-p1'));
    // The client hints survive the override; without its metadata Chrome would send none.
    assert.match(sent[0]!['sec-ch-ua']!, /"Chromium";v="\d+"/);
    const hints = await evaluate<{ brands: number; platform: string; version: string }>(
      tab,
      `navigator.userAgentData.getHighEntropyValues(['fullVersionList']).then((data) =>
         ({ brands: data.brands.length, platform: data.platform, version: data.fullVersionList[0].version }))`,
    );
    assert.ok(hints.brands >= 2 && hints.platform && /^\d+\./.test(hints.version), JSON.stringify(hints));
    const page = await evaluate<Record<string, unknown>>(
      tab,
      `({ headless: navigator.userAgent.includes('Headless'), webdriver: navigator.webdriver,
          focus: document.hasFocus(), width: innerWidth, height: innerHeight })`,
    );
    assert.deepEqual(page, { headless: false, webdriver: false, focus: true, width: 1366, height: 900 });
  });

  test('draws no numbers before the site list is seeded', async () => {
    const quick = { ...cfg, extension: { ...cfg.extension, wait_ms: 200 } };
    const page = await visit(tab, search('found-p1'), quick);
    assert.equal(page.extensionActive, false);
  });

  test('after seeding, settle makes the extension number a page that never changes by itself', async () => {
    await session.setSiteList(['www.Example.com']);
    const page = await visit(tab, search('static'), cfg);
    assert.equal(page.extensionActive, true);
    assert.deepEqual(
      page.items.map((item) => item.extensionRank),
      [1, 2, 3],
    );
  });

  test('walks a row to page 2 through the Next link and saves the proof', async () => {
    await tab.setBlockedDomains(['example.com']);
    const first = await visit(tab, search('found-p2'), cfg);
    assert.equal(first.kind, 'results');
    assert.ok(first.nextPageHref);

    const nextPage = new URL(first.nextPageHref!, search('found-p2')).href;
    const second = await visit(tab, nextPage, cfg, search('found-p2'));
    assert.equal(second.start, 10);
    assert.deepEqual(
      second.items.map((item) => item.extensionRank),
      second.items.map((item) => 11 + item.index),
    );
    const match = second.items.findIndex((item) => item.host === 'example.com');
    assert.equal(second.items[match]!.extensionRank, 13);
    assert.equal(second.items[match]!.extensionHighlighted, true);

    await tab.decorate({ highlightIndex: match, banner: 'proof "quoted"   text', fallbackNumbers: null });
    assert.ok(await evaluate(tab, `document.documentElement.innerText.includes('proof "quoted"')`));
    assert.ok(await evaluate(tab, `document.querySelector('[data-rankcheck-outlined]') !== null`));
    const jpeg = path.join(dir, 'shots', 'a.jpg'); // the folder does not exist yet
    await tab.screenshot(jpeg, cfg.screenshot);
    assert.deepEqual([...(await readFile(jpeg)).subarray(0, 2)], [0xff, 0xd8]);
    const png = path.join(dir, 'shots', 'a.png');
    await tab.screenshot(png, { ...cfg.screenshot, format: 'png', full_page: false });
    assert.equal((await readFile(png)).toString('latin1', 1, 4), 'PNG');
    assert.deepEqual(fake().errors, []);
  });

  test('shows captcha, hard block and consent pages as they come', async () => {
    const captcha = await tab.navigate(search('captcha-once'));
    assert.equal(new URL(captcha.finalUrl).pathname, '/sorry/index');
    assert.equal((await analyse(tab, cfg)).kind, 'captcha');

    const blocked = await tab.navigate(search('hard-block'));
    assert.equal(blocked.httpStatus, 429);
    assert.equal((await analyse(tab, cfg)).kind, 'hard-block');

    const consent = await tab.navigate(search('consent'));
    assert.equal(new URL(consent.finalUrl).hostname, 'consent.google.com');
    assert.equal((await analyse(tab, cfg)).kind, 'consent');
    assert.equal((await tab.navigate(consent.finalUrl)).error, undefined, 'consent pages are on the allowlist');
  });

  test('reports a failed load instead of throwing', async () => {
    const impatient = fakedSession();
    await session.close();
    try {
      await impatient.session.launch({ ...cfg, serp: { ...cfg.serp, nav_timeout_ms: 500 } });
      const nav = await (await impatient.session.openTab()).navigate(search('slow'));
      assert.match(nav.error!, /timeout/i);
      assert.equal(nav.finalUrl, search('slow'));
      assert.equal(nav.httpStatus, null);
    } finally {
      await impatient.session.close();
    }
    await session.launch(cfg);
    tab = await session.openTab();
  });

  test('refuses to navigate outside the allowlist', async () => {
    await tab.navigate(search('found-p1'));
    const requests = fake().requests.length;
    for (const url of [
      'https://example.com/',
      'http://www.google.com/search?q=a',
      'https://www.google.com/url?q=https://example.com/',
      'https://www.google.com/goto?url=abc',
      '/goto?url=abc',
      'https://www.google.de/search?q=a',
      'about:blank',
    ]) {
      await assert.rejects(tab.navigate(url), /outside the allowlist/, url);
    }
    assert.equal(fake().requests.length, requests);
    assert.equal(await evaluate(tab, 'location.href'), search('found-p1'));
  });

  test('relaunchHeaded reopens the same profile at the captcha, where it can be solved', async () => {
    const sorry = (await tab.navigate(search('captcha-once'))).finalUrl;
    const replacement = await session.relaunchHeaded(sorry);
    assert.equal(await evaluate(replacement, 'location.href'), sorry);
    await assert.rejects(session.relaunchHeaded('https://example.com/'), /outside the allowlist/);

    const { button } = CAPTCHA_TARGETS;
    // The button lives in a cross-site iframe that may still be loading, so click until the page moves on.
    await waitFor(async () => {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await replacement.cdp().send('Input.dispatchMouseEvent', { type, ...button, button: 'left', clickCount: 1 });
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      return (await evaluate<string>(replacement, 'location.pathname')) === '/search';
    });
    await replacement.settle(cfg);
    assert.equal((await analyse(replacement, cfg)).kind, 'results');
    // The replacement browser was seeded with the site list again.
    assert.ok((await extensionRanks(replacement, cfg)).every((rank) => rank !== null));
    assert.equal(disconnects, 0, 'closing on purpose is not a disconnect');
    tab = replacement;
  });

  test('stays up when every tab is closed, and opens new ones', async () => {
    await tab.close();
    await tab.close(); // idempotent
    const second = await session.openTab();
    await second.close();
    tab = await session.openTab();
    assert.equal((await visit(tab, search('found-p1'), cfg)).extensionActive, true);
    assert.equal(disconnects, 0);
  });

  test('keeps preloading off in the profile', async () => {
    await session.close();
    await session.close(); // idempotent
    assert.equal(await readPreloadingPref(cfg.chrome.profile_dir), 2);
    await assert.rejects(session.openTab(), /not running/);
  });

  test('reports an extension that cannot be loaded, without throwing', async () => {
    const launched = await session.launch({
      ...cfg,
      extension: { ...cfg.extension, path: path.join(dir, 'no-such-extension') },
    });
    assert.equal(launched.extension.loaded, false);
    assert.match(launched.extension.error!, /not an unpacked extension/);
    await session.close();
  });

  test('reports a browser that goes away by itself', async () => {
    await session.launch(cfg);
    const doomed = await session.openTab();
    const before = disconnects;
    await doomed
      .cdp()
      .send('Browser.close')
      .catch(() => {});
    await waitFor(() => disconnects === before + 1);
  });
});

/** Chrome's error text for a request the client blocked; for sub-resources it appends `.Inspector`. */
const BLOCKED = /^net::ERR_BLOCKED_BY_CLIENT(\.Inspector)?$/;

/** The Chrome net error each URL ends with when the page requests it. */
async function requestErrors(tab: SearchTab, urls: string[]): Promise<string[]> {
  const cdp = tab.cdp();
  await cdp.send('Network.enable');
  const requested = new Map<string, string>();
  const errors = new Map<string, string>();
  const onSent = (e: { requestId: string; request: { url: string } }) => requested.set(e.requestId, e.request.url);
  const onFailed = (e: { requestId: string; errorText: string }) =>
    errors.set(requested.get(e.requestId) ?? '', e.errorText);
  cdp.on('Network.requestWillBeSent', onSent);
  cdp.on('Network.loadingFailed', onFailed);
  try {
    await evaluate(
      tab,
      `Promise.all(${JSON.stringify(urls)}.map((url) => fetch(url, { mode: 'no-cors' }).catch(() => {})))`,
    );
    await waitFor(() => urls.every((url) => errors.has(url)));
    return urls.map((url) => errors.get(url)!);
  } finally {
    cdp.off('Network.requestWillBeSent', onSent);
    cdp.off('Network.loadingFailed', onFailed);
    await cdp.send('Network.disable');
  }
}

async function assertBlocked(tab: SearchTab, urls: string[]): Promise<void> {
  (await requestErrors(tab, urls)).forEach((error, i) => assert.match(error, BLOCKED, urls[i]));
}

/** Without the guard these still fail, because test Chrome resolves no names, but with another error. */
async function assertNotBlocked(tab: SearchTab, urls: string[]): Promise<void> {
  (await requestErrors(tab, urls)).forEach((error, i) => assert.doesNotMatch(error, BLOCKED, urls[i]));
}

describe('request guard', { skip, timeout: 300_000 }, () => {
  let dir: string;
  let cfg: Config;
  let session: BrowserSession;
  let tab: SearchTab;

  /** Puts the tab on a Google page and turns the tab's own interception off again. */
  async function openResults(on: SearchTab): Promise<void> {
    const stop = await servePage(on, search('guard'), PREFLIGHT_HTML);
    assert.equal((await on.navigate(search('guard'))).error, undefined);
    await stop();
  }

  test.before(async () => {
    dir = await tempDir();
    cfg = testConfig(dir);
    session = createBrowserSession(sources);
    await session.launch(cfg);
    tab = await session.openTab();
    await openResults(tab);
  });

  test.after(async () => {
    await session.close();
    await removeTempDir(dir);
  });

  test('always blocks the click redirectors', async () => {
    await assertBlocked(tab, ['https://www.google.com/url?q=x', 'https://www.google.com/goto?url=abc']);
    await assertNotBlocked(tab, ['https://example.com/before-any-row']);
  });

  test('a request to a blocked domain fails with ERR_BLOCKED_BY_CLIENT', async () => {
    await tab.setBlockedDomains(['example.com']);
    await assertBlocked(tab, [
      'https://example.com/page',
      'https://www.example.com/page',
      'https://shop.example.com:8443/page',
    ]);
    await assertNotBlocked(tab, ['https://notexample.com/', 'https://www.google.com/urlaub?u=https://example.com/']);
  });

  test("blocks in new tabs too, and blocks every tab's domains while that tab is open", async () => {
    const second = await session.openTab();
    await openResults(second);
    await assertBlocked(second, ['https://example.com/new-tab']);
    await second.setBlockedDomains(['other.test']);
    await assertBlocked(tab, ['https://example.com/a', 'https://other.test/b']);
    await second.close();
    await assertNotBlocked(tab, ['https://other.test/b']);
  });

  test('blocks a navigation, not only sub-resources', async () => {
    const cdp = tab.cdp();
    const failed: string[] = [];
    const onFailed = (e: { type: string; errorText: string }) => {
      if (e.type === 'Document') failed.push(e.errorText);
    };
    await cdp.send('Network.enable');
    cdp.on('Network.loadingFailed', onFailed);
    await evaluate(tab, `setTimeout(() => { location.href = 'https://www.example.com/clicked'; }, 0)`);
    await waitFor(() => failed.length > 0);
    cdp.off('Network.loadingFailed', onFailed);
    await cdp.send('Network.disable');
    assert.deepEqual(failed, ['net::ERR_BLOCKED_BY_CLIENT']);
  });

  test('still blocks after the browser is closed and launched again', async () => {
    await session.close();
    await session.launch(cfg);
    tab = await session.openTab();
    await openResults(tab);
    await assertBlocked(tab, ['https://example.com/after-relaunch']);
  });
});

describe('preflight', { skip, timeout: 300_000 }, () => {
  let dir: string;
  let cfg: Config;

  test.before(async () => {
    dir = await tempDir();
    cfg = testConfig(dir);
  });

  test.after(() => removeTempDir(dir));

  test('passes with the test extension', async () => {
    const checks = await preflight(cfg);
    assert.deepEqual(
      checks.filter((check) => !check.ok),
      [],
    );
    assert.deepEqual(
      checks.map((check) => check.id),
      ['chrome', 'pipe', 'extension', 'screenshot', 'preloading', 'output', 'disk'],
    );
  });

  test('explains a missing extension, and tolerates it when it is not required', async () => {
    const broken = { ...cfg, extension: { ...cfg.extension, path: path.join(dir, 'no-such-extension') } };
    const failed = (await preflight(broken)).filter((check) => !check.ok);
    assert.deepEqual(
      failed.map((check) => check.id),
      ['extension'],
    );
    assert.ok(failed[0]!.fix);
    const optional = await preflight({ ...broken, extension: { ...broken.extension, required: false } });
    assert.ok(optional.every((check) => check.ok));
    assert.match(optional.find((check) => check.id === 'extension')!.detail, /its own numbers/);
  });
});

describe(
  'the real rank extension',
  {
    skip: skip || (realExtension ? false : 'set RANKCHECK_TEST_EXTENSION to an unpacked copy of it'),
    timeout: 300_000,
  },
  () => {
    test('loads headless, and a seeded site list makes it number a local results page', async () => {
      const dir = await tempDir();
      const cfg = testConfig(dir, realExtension!);
      const { session, fake } = fakedSession();
      try {
        const launched = await session.launch(cfg);
        assert.equal(launched.extension.loaded, true, launched.extension.error);
        const tab = await session.openTab();
        await tab.setBlockedDomains(['example.com']);
        await session.setSiteList(['example.com']);

        const first = await visit(tab, search('found-p1'), cfg);
        assert.ok(first.items.length >= 3);
        assert.equal(first.extensionActive, true);
        assert.deepEqual(
          first.items.map((item) => item.extensionRank),
          first.items.map((item) => item.builtinRank),
        );
        const nextPage = new URL(first.nextPageHref!, search('found-p1')).href;
        const second = await visit(tab, nextPage, cfg, search('found-p1'));
        assert.equal(second.items[0]!.extensionRank, 11);
        // A page that never changes after load is numbered only because settle nudges it.
        assert.equal((await visit(tab, search('static'), cfg)).extensionActive, true);
        assert.ok(await evaluate(tab, `document.querySelector('${FIXTURE_RESULT_SELECTOR}.serp-rank') !== null`));
        assert.deepEqual(fake().errors, []);
      } finally {
        await session.close();
        await removeTempDir(dir);
      }
    });

    test('passes preflight', async () => {
      const dir = await tempDir();
      try {
        const checks = await preflight(testConfig(dir, realExtension!));
        console.log(checks.map((check) => `${check.ok ? 'ok ' : 'FAIL'} ${check.id}: ${check.detail}`).join('\n'));
        assert.deepEqual(
          checks.filter((check) => !check.ok),
          [],
        );
      } finally {
        await removeTempDir(dir);
      }
    });
  },
);
