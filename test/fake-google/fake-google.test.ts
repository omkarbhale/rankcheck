import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Browser, Page } from 'puppeteer-core';
import type { MatchMode, SerpAnalysis, SerpPageScriptOptions } from '../../src/contracts/index.ts';
import { SERP_ANALYSE_SOURCE } from '../../src/serp/analyse.page.ts';
import { matchTarget } from '../../src/serp/match.ts';
import {
  attachFakeGoogle,
  CAPTCHA_ORIGIN,
  captchaInputFocused,
  captchaReady,
  CAPTCHA_TARGETS,
  createRouter,
  DEFAULT_SCENARIOS,
  FIXTURE_DIR,
  launchTestChrome,
  renderFixture,
  TARGET_DOMAIN,
  testChromeSkip,
  testExtensionPath,
  type FakeGoogle,
} from './index.ts';

interface Expected {
  fixture: string;
  url: string;
  kind: string;
  start: number;
  items: { shownUrl: string; host: string | null; title: string }[];
  resultTitleCount: number;
  nextPageHref: string | null;
  correctedQuery: string | null;
}
const expected: Expected[] = JSON.parse(readFileSync(join(FIXTURE_DIR, 'expected.json'), 'utf8'));
const fixtureNames = readdirSync(FIXTURE_DIR)
  .filter((file) => file.endsWith('.html'))
  .map((file) => file.slice(0, -'.html'.length));

const search = (query: string, start?: number): string =>
  `https://www.google.com/search?q=${encodeURIComponent(query)}${start === undefined ? '' : `&start=${start}`}`;

function fulfilled(route: ReturnType<ReturnType<typeof createRouter>['route']>) {
  assert.equal(route.do, 'fulfill');
  return route as Extract<typeof route, { do: 'fulfill' }>;
}

describe('routing (no browser)', () => {
  test('only loopback and non-http requests are left alone; other hosts fail', () => {
    const router = createRouter();
    for (const url of ['http://127.0.0.1:8080/', 'http://localhost/x', 'http://[::1]/', 'data:text/plain,x']) {
      assert.equal(router.route(url).do, 'continue', url);
    }
    for (const url of [
      'https://example.com/',
      'https://www.google.com.evil.example/search?q=found-p1',
      'http://www.google.com/search?q=found-p1',
      'https://clients2.google.com/service/update2/crx',
      'https://www.gstatic.com/x.js',
      'http://127.0.0.1.example/',
    ]) {
      assert.equal(router.route(url).do, 'fail', url);
    }
  });

  test('pages are keyed by query and start, on any Google domain', () => {
    const router = createRouter();
    const page1 = fulfilled(router.route(search('found-p2 #17')));
    assert.equal(page1.status, 200);
    assert.match(page1.body, /q=found-p2%20%2317&amp;sca_esv=fake&amp;ei=fakeEi&amp;start=10/);
    assert.doesNotMatch(page1.body, /__[A-Z_]+__/);
    assert.match(fulfilled(router.route(search('found-p2', 10))).body, /Buying guide \| Example Store/);
    assert.equal(fulfilled(router.route('https://www.google.co.in/search?q=found-p1')).status, 200);
    assert.equal(fulfilled(router.route(search('found-p2', 20))).status, 404);
    assert.equal(fulfilled(router.route(search('no such scenario'))).status, 404);
    assert.equal(fulfilled(router.route(search('constructor'))).status, 404);
    assert.equal(fulfilled(router.route('https://www.google.com/goto?url=x')).status, 404);
  });

  test('queries are escaped into the page', () => {
    const router = createRouter({ fallback: { pages: { 0: 'results-p1' } } });
    const body = fulfilled(router.route(search('<script>"a&b'))).body;
    assert.match(body, /&lt;script&gt;&quot;a&amp;b/);
  });

  test('own scenarios and a fallback can be added', () => {
    const router = createRouter({
      scenarios: { 'trail shoes': { pages: { 0: 'sitelinks' } } },
      fallback: { pages: { 0: 'no-results' } },
    });
    assert.match(fulfilled(router.route(search('trail shoes'))).body, /Example Store: official site/);
    assert.match(fulfilled(router.route(search('anything else'))).body, /did not match any documents/);
  });

  test('captcha-once gates both pages until solved, and reset() restores it', () => {
    const router = createRouter();
    const sorry = fulfilled(router.route(search('captcha-once'))).headers.location!;
    assert.equal(new URL(sorry).pathname, '/sorry/index');
    assert.equal(fulfilled(router.route(search('captcha-once', 10))).status, 302);
    assert.match(fulfilled(router.route(sorry)).body, /id="captcha-form"/);
    assert.match(fulfilled(router.route(sorry)).body, /id="captcha-form"/, 'reloading does not solve it');
    const back = fulfilled(router.route(`${sorry}&solved=1`));
    assert.equal(back.headers.location, search('captcha-once'));
    assert.equal(fulfilled(router.route(search('captcha-once'))).status, 200);
    router.reset();
    assert.equal(fulfilled(router.route(search('captcha-once'))).status, 302);
  });

  test('consent redirects until accepted', () => {
    const router = createRouter();
    const consent = fulfilled(router.route(search('consent'))).headers.location!;
    assert.equal(new URL(consent).host, 'consent.google.com');
    assert.match(fulfilled(router.route(consent)).body, /Before you continue/);
    const save = `https://consent.google.com/save?continue=${encodeURIComponent(search('consent'))}`;
    assert.equal(fulfilled(router.route(save)).headers.location, search('consent'));
    assert.equal(fulfilled(router.route(search('consent'))).status, 200);
  });

  test('hard-block ends on a /sorry/ page with status 429 and no captcha', () => {
    const router = createRouter();
    const sorry = fulfilled(router.route(search('hard-block'))).headers.location!;
    const blocked = fulfilled(router.route(sorry));
    assert.equal(blocked.status, 429);
    assert.doesNotMatch(blocked.body, /captcha-form|<iframe/);
  });

  test('slow answers late', () => {
    assert.equal(fulfilled(createRouter().route(search('slow'))).delayMs, 3000);
  });
});

describe('fixtures', () => {
  test('every scenario names existing fixtures, and every results fixture has expectations', () => {
    for (const [query, scenario] of Object.entries(DEFAULT_SCENARIOS)) {
      for (const name of Object.values(scenario.pages)) assert.ok(fixtureNames.includes(name), `${query}: ${name}`);
    }
    assert.deepEqual(
      expected.map((entry) => entry.fixture).sort(),
      fixtureNames.filter((name) => name !== 'captcha-frame').sort(),
    );
  });

  test('every page changes its DOM after load, except the static one', () => {
    for (const name of fixtureNames) {
      assert.equal(renderFixture(name).includes("late.className = 'fg-late'"), name !== 'static', name);
    }
  });

  test('result links are opaque /goto links, as on live Google', () => {
    const body = renderFixture('results-p1');
    assert.equal([...body.matchAll(/jscontroller="SC7lYd"/g)].length, 8);
    assert.equal([...body.matchAll(/<a jsname="UWckNb" href="\/goto\?url=/g)].length, 8);
  });
});

const SERP_OPTIONS: SerpPageScriptOptions = {
  resultSelector: 'div[jscontroller="SC7lYd"]',
  startParam: 'start',
  nextLinkSelector: '#pnnext',
};

/** WP5's page script, sent the way BrowserSession sends it. */
const analyse = async (page: Page): Promise<SerpAnalysis> =>
  (await page.evaluate(`(${SERP_ANALYSE_SOURCE})(${JSON.stringify(SERP_OPTIONS)})`)) as SerpAnalysis;

const rankOf = (analysis: SerpAnalysis, mode: MatchMode = 'host'): number | null =>
  matchTarget(analysis.items, TARGET_DOMAIN, mode)?.builtinRank ?? null;

describe('in headless Chrome', { skip: testChromeSkip(), timeout: 180_000 }, () => {
  let browser: Browser;
  let fake: FakeGoogle;
  let page: Page;
  let openedBeforeAttach: Page;

  before(async () => {
    browser = await launchTestChrome();
    openedBeforeAttach = await browser.newPage();
    fake = await attachFakeGoogle(browser);
    page = await browser.newPage();
  });
  after(async () => {
    await browser?.close();
  });

  test('a tab that was already open is intercepted', async () => {
    fake.reset();
    assert.equal((await openedBeforeAttach.goto(search('found-p1')))?.status(), 200);
    assert.equal(fake.requests.filter((r) => r.url === search('found-p1') && r.action === 'fulfilled').length, 1);
    await openedBeforeAttach.close();
  });

  test('the SERP analysis reads every fixture as expected.json says', async () => {
    for (const entry of expected) {
      fake.reset();
      const response = await page.goto(entry.url);
      assert.equal(response?.status(), entry.kind === 'hard-block' ? 429 : 200, entry.fixture);
      assert.equal(page.url(), entry.url);
      const { items, extensionActive, ...analysis } = await analyse(page);
      const { kind, start, resultTitleCount, nextPageHref, correctedQuery } = entry;
      assert.deepEqual(analysis, { kind, start, resultTitleCount, nextPageHref, correctedQuery }, entry.fixture);
      assert.deepEqual(
        items.map(({ shownUrl, host, title }) => ({ shownUrl, host, title })),
        entry.items,
        entry.fixture,
      );
      assert.equal(extensionActive, false, entry.fixture);
      items.forEach((item, index) => assert.equal(item.builtinRank, start + index + 1, entry.fixture));
      if (entry.fixture !== 'static') await page.waitForSelector('.fg-late');
    }
    assert.deepEqual(fake.errors, []);
  });

  test('every scenario loads', async () => {
    for (const [query, scenario] of Object.entries(DEFAULT_SCENARIOS)) {
      fake.reset();
      const started = Date.now();
      const response = await page.goto(search(query));
      const url = new URL(page.url());
      if (scenario.gate === 'captcha-once') {
        assert.equal(url.pathname, '/sorry/index', query);
        assert.ok(await page.$('#captcha-form'), query);
      } else if (scenario.gate === 'consent-once') {
        assert.equal(url.host, 'consent.google.com', query);
      } else if (scenario.gate === 'hard-block') {
        assert.equal(url.pathname, '/sorry/index', query);
        assert.equal(response?.status(), 429, query);
      } else {
        assert.equal(response?.status(), 200, query);
        assert.equal(page.url(), search(query));
      }
      if (scenario.delayMs) assert.ok(Date.now() - started >= scenario.delayMs, `${query} answered early`);
    }
    assert.deepEqual(fake.errors, []);
  });

  test('the target domain ranks where each scenario says', async () => {
    const ranks: [query: string, start: number | undefined, host: number | null, text: number | null][] = [
      ['found-p1', undefined, 4, 2], // a look-alike's snippet mentions the domain at 2
      ['found-p2', undefined, null, 2],
      ['found-p2', 10, 13, 13],
      ['not-found', undefined, null, 2],
      ['not-found', 10, null, null],
      ['sitelinks', undefined, 1, 1],
      ['corrected', undefined, 2, 2],
      ['static', undefined, 2, 2],
    ];
    for (const [query, start, host, text] of ranks) {
      await page.goto(search(query, start));
      const analysis = await analyse(page);
      assert.equal(rankOf(analysis), host, `${query} start=${start}`);
      assert.equal(rankOf(analysis, 'extension-text'), text, `${query} start=${start}, extension-text`);
    }
  });

  test('page 2 is reached through the Next link', async () => {
    fake.reset();
    await page.goto(search('found-p2 #3'));
    await page.goto((await analyse(page)).nextPageHref!);
    assert.equal(new URL(page.url()).searchParams.get('start'), '10');
    assert.equal(new URL(page.url()).searchParams.get('q'), 'found-p2 #3');
    assert.equal(rankOf(await analyse(page)), 13);
  });

  test('the captcha button and input are in an out-of-process iframe and answer real input', async () => {
    fake.reset();
    await page.goto(search('captcha-once'));
    const frameTarget = await browser.waitForTarget((target) => target.url().startsWith(CAPTCHA_ORIGIN), {
      timeout: 15_000,
    });
    assert.ok(frameTarget);
    const frame = await page.waitForFrame((candidate) => candidate.url().startsWith(CAPTCHA_ORIGIN));
    await frame.waitForSelector('#solve');
    const targets = await (await page.createCDPSession()).send('Target.getTargets', { filter: [{ type: 'iframe' }] });
    assert.ok(
      targets.targetInfos.some((info) => info.url.startsWith(CAPTCHA_ORIGIN)),
      'the iframe has its own target',
    );
    // Its own requests are intercepted too: the fake sees and fails them.
    const outcome = await frame.evaluate(() =>
      fetch('https://example.org/from-frame', { mode: 'no-cors' }).then(
        () => 'sent',
        () => 'failed',
      ),
    );
    assert.equal(outcome, 'failed');
    assert.ok(fake.requests.some((r) => r.url === 'https://example.org/from-frame' && r.action === 'failed'));

    await captchaReady(page);
    await page.mouse.click(CAPTCHA_TARGETS.input.x, CAPTCHA_TARGETS.input.y);
    await captchaInputFocused(frame);
    await page.keyboard.type('hello');
    await page.waitForFunction(() => document.getElementById('fg-typed')?.textContent === 'hello');

    await Promise.all([
      page.waitForFunction(() => location.pathname === '/search' && !!document.querySelector('#rso a h3')),
      page.mouse.click(CAPTCHA_TARGETS.button.x, CAPTCHA_TARGETS.button.y),
    ]);
    assert.equal(page.url(), search('captcha-once'));
    assert.ok(fake.requests.some((r) => r.url.startsWith(CAPTCHA_ORIGIN) && r.action === 'fulfilled'));
    assert.deepEqual(fake.errors, []);
  });

  test('accepting consent leads to the results', async () => {
    fake.reset();
    await page.goto(search('consent'));
    await Promise.all([page.waitForNavigation(), page.click('#accept')]);
    assert.equal(page.url(), search('consent'));
    assert.ok(await page.$('#rso a h3'));
  });

  test('a tab that navigates the moment it opens is already intercepted', async () => {
    fake.reset();
    for (let i = 0; i < 3; i += 1) {
      const tab = await browser.newPage();
      assert.equal((await tab.goto(search('found-p1')))?.status(), 200);
      await tab.close();
    }
    const opened = browser.waitForTarget((target) => target.url() === search('sitelinks'));
    await page.goto(search('found-p1'));
    await page.evaluate((url) => void window.open(url), search('sitelinks'));
    const popup = (await (await opened).page())!;
    await popup.waitForSelector('#rso a h3');
    await popup.close();
    assert.equal(fake.requests.filter((r) => r.url === search('sitelinks') && r.action === 'fulfilled').length, 1);
  });

  test('non-loopback requests fail; loopback requests pass', async () => {
    fake.reset();
    const server = createServer((_, res) => res.end('<p id="local">local</p>'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      assert.ok(await page.$('#local'));
      await assert.rejects(page.goto('https://example.org/'), /ERR_NAME_NOT_RESOLVED/);
      await page.goto(search('found-p1'));
      const outcome = await page.evaluate(() =>
        fetch('https://example.org/beacon', { mode: 'no-cors' }).then(
          () => 'sent',
          () => 'failed',
        ),
      );
      assert.equal(outcome, 'failed');
      assert.equal(
        fake.requests.filter((r) => r.url.startsWith('https://example.org/') && r.action === 'failed').length,
        2,
      );
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});

const extensionSkip = (): false | string =>
  testChromeSkip() ||
  (testExtensionPath()
    ? false
    : 'RANKCHECK_TEST_EXTENSION is not set (unpacked copy of the "Google rank checker" extension)');

describe('with the real rank extension', { skip: extensionSkip(), timeout: 180_000 }, () => {
  let browser: Browser;
  let page: Page;

  before(async () => {
    browser = await launchTestChrome({ extensions: [testExtensionPath()!] });
    await attachFakeGoogle(browser);
    const worker = await browser.waitForTarget(
      (target) => target.type() === 'service_worker' && target.url().startsWith('chrome-extension://'),
    );
    await (await worker.worker())!.evaluate(
      `chrome.storage.sync.set({
        mysites: [{ hostname: 'example.com', origin: 'https://example.com' }],
        'counter-enabled': true,
        'highlighting-enabled': true,
      })`,
    );
    page = await browser.newPage();
  });
  after(async () => {
    await browser?.close();
  });

  const ranks = () =>
    page.$$eval('div[jscontroller="SC7lYd"]', (items) =>
      items.map((item) => (item.classList.contains('serp-rank') ? Number(item.getAttribute('data-rank')) : null)),
    );
  const numbered = () => page.waitForSelector('div[jscontroller="SC7lYd"].serp-rank[data-rank]', { timeout: 15_000 });
  const range = (from: number, length: number) => Array.from({ length }, (_, i) => from + i);

  test('numbers page 1 from 1 to N', async () => {
    await page.goto(search('found-p1'));
    await numbered();
    assert.deepEqual(await ranks(), range(1, 8));
  });

  test('numbers page 2 from 11', async () => {
    await page.goto(search('found-p2', 10));
    await numbered();
    assert.deepEqual(await ranks(), range(11, 7));
  });

  test('the SERP analysis reads the extension numbers and highlight', async () => {
    for (const [query, start, rank] of [
      ['found-p1', undefined, 4],
      ['found-p2', 10, 13],
    ] as const) {
      await page.goto(search(query, start));
      await page.waitForSelector('.serptrends-item', { timeout: 15_000 });
      await numbered();
      const analysis = await analyse(page);
      assert.equal(analysis.extensionActive, true);
      assert.deepEqual(
        analysis.items.map((item) => item.extensionRank),
        analysis.items.map((item) => item.builtinRank),
      );
      const match = matchTarget(analysis.items, TARGET_DOMAIN, 'host');
      assert.equal(match?.extensionRank, rank);
      assert.equal(match?.extensionHighlighted, true);
    }
  });

  test('leaves the static fixture unnumbered until the page changes', async () => {
    await page.goto(search('static'));
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.deepEqual(await ranks(), [null, null, null]);
    await page.evaluate(() => {
      const nudge = document.createElement('div');
      nudge.hidden = true;
      document.body.appendChild(nudge);
      nudge.remove();
    });
    await numbered();
    assert.deepEqual(await ranks(), range(1, 3));
  });
});
