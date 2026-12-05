// Everything that needs a real Chrome, in one file so that only one browser runs at a time.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test, { describe } from 'node:test';
import type { BrowserSession, Config, SearchTab } from '../contracts/index.ts';
import { FIXTURE_RESULT_SELECTOR, PREFLIGHT_HTML, servePage } from './offline-page.ts';
import { preflight } from './preflight.ts';
import { readPreloadingPref } from './prefs.ts';
import { createBrowserSession } from './session.ts';
import { evaluate, removeTempDir, skipWithoutChrome, tempDir, testConfig } from './testing.ts';

const realExtension = process.env.RANKCHECK_TEST_REAL_EXTENSION ?? '';

const PAGE_2 = 'https://www.google.com/search?q=widgets&start=10';

/** Page functions standing in for the sources of src/serp. */
const options = {
  analyseSource: '(opts) => ({ items: document.querySelectorAll(opts.resultSelector).length, opts })',
  decorateSource: '(d) => { document.body.dataset.banner = d.banner; }',
  showWindow: false,
};

const ranks = (tab: SearchTab) =>
  evaluate<(string | null)[]>(
    tab,
    `Array.from(document.querySelectorAll('${FIXTURE_RESULT_SELECTOR}'), (e) => e.getAttribute('data-rank'))`,
  );

const highlighted = (tab: SearchTab) =>
  evaluate<number[]>(
    tab,
    `Array.from(document.querySelectorAll('${FIXTURE_RESULT_SELECTOR}'))
       .flatMap((e, i) => (e.classList.contains('serptrends-item') ? [i] : []))`,
  );

async function load(tab: SearchTab, url: string, cfg: Config, referrer?: string): Promise<void> {
  const stop = await servePage(tab, url, PREFLIGHT_HTML);
  try {
    const nav = await tab.navigate(url, referrer);
    assert.equal(nav.error, undefined);
    assert.equal(nav.httpStatus, 200);
    assert.equal(nav.finalUrl, url);
    await tab.settle(cfg);
  } finally {
    await stop();
  }
}

/** Chrome's error text for a request the client blocked; for sub-resources it appends `.Inspector`. */
const BLOCKED = /^net::ERR_BLOCKED_BY_CLIENT(\.Inspector)?$/;

async function assertBlocked(tab: SearchTab, urls: string[]): Promise<void> {
  (await requestErrors(tab, urls)).forEach((error, i) => assert.match(error, BLOCKED, urls[i]));
}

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
    const deadline = Date.now() + 10_000;
    while (urls.some((url) => !errors.has(url)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return urls.map((url) => errors.get(url) ?? 'no error');
  } finally {
    cdp.off('Network.requestWillBeSent', onSent);
    cdp.off('Network.loadingFailed', onFailed);
    await cdp.send('Network.disable');
  }
}

describe('worker browser', { skip: skipWithoutChrome, timeout: 600_000 }, () => {
  let dir: string;
  let cfg: Config;
  let session: BrowserSession;
  let tab: SearchTab;
  let disconnects = 0;

  test.before(async () => {
    dir = await tempDir();
    cfg = testConfig(dir);
    session = createBrowserSession(options);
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
    const headers: Record<string, string>[] = [];
    const cdp = tab.cdp();
    const onPaused = (e: { request: { url: string; headers: Record<string, string> } }) => {
      if (e.request.url === PAGE_2) headers.push(e.request.headers);
    };
    cdp.on('Fetch.requestPaused', onPaused);
    await load(tab, PAGE_2, cfg, 'https://www.google.com/search?q=widgets');
    cdp.off('Fetch.requestPaused', onPaused);

    assert.match(headers[0]!['User-Agent']!, / Chrome\/\d/);
    assert.doesNotMatch(headers[0]!['User-Agent']!, /Headless/);
    assert.equal(headers[0]!['Referer'], 'https://www.google.com/search?q=widgets');
    const page = await evaluate<{ ua: string; webdriver: boolean; focus: boolean; width: number; height: number }>(
      tab,
      `({ ua: navigator.userAgent, webdriver: navigator.webdriver, focus: document.hasFocus(),
          width: innerWidth, height: innerHeight })`,
    );
    assert.doesNotMatch(page.ua, /Headless/);
    assert.deepEqual({ ...page, ua: '' }, { ua: '', webdriver: false, focus: true, width: 1366, height: 900 });
  });

  test('draws no numbers before the site list is seeded', async () => {
    const quick = { ...cfg, extension: { ...cfg.extension, wait_ms: 200 } };
    await load(tab, 'https://www.google.com/search?q=unseeded', quick);
    assert.deepEqual(await ranks(tab), [null, null, null]);
  });

  test('a seeded site list makes the extension number a static page, from 11 on page 2', async () => {
    await session.setSiteList(['www.Example.com']);
    await load(tab, PAGE_2, cfg);
    assert.deepEqual(await ranks(tab), ['11', '12', '13']); // the page is static, so settle had to nudge it
    assert.deepEqual(await highlighted(tab), [1]);
  });

  test('evaluates the injected page scripts', async () => {
    const opts = { resultSelector: FIXTURE_RESULT_SELECTOR, startParam: 'start', nextLinkSelector: '#pnnext' };
    assert.deepEqual(await tab.analyse(opts), { items: 3, opts });
    await tab.decorate({ highlightIndex: null, banner: 'proof "quoted"   text', fallbackNumbers: null });
    assert.equal(await evaluate(tab, 'document.body.dataset.banner'), 'proof "quoted"   text');
  });

  test('saves screenshots in the configured format, creating the folder', async () => {
    const jpeg = path.join(dir, 'shots', 'a.jpg');
    await tab.screenshot(jpeg, cfg.screenshot);
    assert.deepEqual([...(await readFile(jpeg)).subarray(0, 2)], [0xff, 0xd8]);
    const png = path.join(dir, 'shots', 'a.png');
    await tab.screenshot(png, { ...cfg.screenshot, format: 'png', full_page: false });
    assert.equal((await readFile(png)).toString('latin1', 1, 4), 'PNG');
  });

  test('refuses to navigate outside the allowlist', async () => {
    const before = await evaluate(tab, 'location.href');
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
    assert.equal(await evaluate(tab, 'location.href'), before);
  });

  test('blocks the row domain and the click redirectors with ERR_BLOCKED_BY_CLIENT', async () => {
    await tab.setBlockedDomains(['example.com']);
    await assertBlocked(tab, [
      'https://example.com/page',
      'https://www.example.com/page',
      'https://shop.example.com:8443/page',
      'https://www.google.com/url?q=x',
      'https://www.google.com/goto?url=abc',
    ]);
    // Others are not blocked by us; they fail only because the test resolves no names.
    const allowed = ['https://notexample.com/', 'https://www.google.com/urlaub?u=https://example.com/'];
    for (const error of await requestErrors(tab, allowed)) {
      assert.doesNotMatch(error, BLOCKED);
      assert.notEqual(error, 'no error');
    }
  });

  test('blocks in new tabs too, and blocks every tab\'s domains while that tab is open', async () => {
    const second = await session.openTab();
    await load(second, PAGE_2, cfg);
    await assertBlocked(second, ['https://example.com/new-tab']);
    await second.setBlockedDomains(['other.test']);
    await assertBlocked(tab, ['https://example.com/a', 'https://other.test/b']);
    await second.close();
    assert.doesNotMatch((await requestErrors(tab, ['https://other.test/b']))[0]!, BLOCKED);
  });

  test('blocks a navigation and a new window, not only sub-resources', async () => {
    await load(tab, PAGE_2, cfg);
    const cdp = tab.cdp();
    const failed: string[] = [];
    const onFailed = (e: { type: string; errorText: string }) => {
      if (e.type === 'Document') failed.push(e.errorText);
    };
    await cdp.send('Network.enable');
    cdp.on('Network.loadingFailed', onFailed);
    await evaluate(tab, `setTimeout(() => { location.href = 'https://www.example.com/clicked'; }, 0)`);
    const deadline = Date.now() + 10_000;
    while (failed.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    cdp.off('Network.loadingFailed', onFailed);
    await cdp.send('Network.disable');
    assert.deepEqual(failed, ['net::ERR_BLOCKED_BY_CLIENT']);
  });

  test('reports a failed load instead of throwing', async () => {
    const nav = await tab.navigate('https://www.google.com/search?q=unreachable');
    assert.match(nav.error!, /net::ERR_NAME_NOT_RESOLVED/);
    assert.equal(nav.finalUrl, 'https://www.google.com/search?q=unreachable');
    assert.equal(nav.httpStatus, null);
  });

  test('relaunchHeaded reopens the same profile, seeded and guarded again', async () => {
    const replacement = await session.relaunchHeaded('https://www.google.com/sorry/index?continue=x');
    await load(replacement, PAGE_2, cfg);
    assert.deepEqual(await ranks(replacement), ['11', '12', '13']);
    assert.deepEqual(await highlighted(replacement), [1]);
    await assertBlocked(replacement, ['https://example.com/a']);
    await assert.rejects(session.relaunchHeaded('https://example.com/'), /outside the allowlist/);
    assert.equal(disconnects, 0, 'closing on purpose is not a disconnect');
    tab = replacement;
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
    await doomed.cdp().send('Browser.close').catch(() => {});
    const deadline = Date.now() + 10_000;
    while (disconnects === before && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(disconnects, before + 1);
  });

  test('preflight passes with the test extension', async () => {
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

  test('preflight explains a missing extension, and tolerates it when it is not required', async () => {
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
    skip: skipWithoutChrome || (realExtension ? false : 'set RANKCHECK_TEST_REAL_EXTENSION to an unpacked copy of it'),
    timeout: 300_000,
  },
  () => {
    test('loads headless, and a seeded site list makes it number a local results page', async () => {
      const dir = await tempDir();
      const cfg = testConfig(dir, realExtension);
      const session = createBrowserSession(options);
      try {
        const launched = await session.launch(cfg);
        assert.equal(launched.extension.loaded, true, launched.extension.error);
        const tab = await session.openTab();
        await tab.setBlockedDomains(['example.com']);
        await session.setSiteList(['example.com']);
        await load(tab, PAGE_2, cfg);
        assert.deepEqual(await ranks(tab), ['11', '12', '13']);
        assert.deepEqual(await highlighted(tab), [1]);
        assert.ok(await evaluate(tab, `document.querySelector('.serp-rank') !== null`));
      } finally {
        await session.close();
        await removeTempDir(dir);
      }
    });

    test('preflight passes with it', async () => {
      const dir = await tempDir();
      try {
        const checks = await preflight(testConfig(dir, realExtension));
        assert.deepEqual(
          checks.filter((check) => !check.ok),
          [],
        );
        console.log(checks.map((check) => `${check.id}: ${check.detail}`).join('\n'));
      } finally {
        await removeTempDir(dir);
      }
    });
  },
);
