// The page scripts against the pages in testdata/. The browser tests need RANKCHECK_TEST_CHROME; the static ones
// always run. Every request is answered from testdata/ or aborted, so nothing reaches the network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import type { Decoration, SerpAnalysis, SerpItem, SerpKind, SerpPageScriptOptions } from '../contracts/index.ts';
import { SERP_ANALYSE_SOURCE } from './analyse.page.ts';
import { SERP_DECORATE_SOURCE } from './decorate.page.ts';
import { matchTarget } from './match.ts';

const OPTIONS: SerpPageScriptOptions = {
  resultSelector: 'div[jscontroller="SC7lYd"]',
  startParam: 'start',
  nextLinkSelector: '#pnnext',
};

const html = (file: string): string => readFileSync(new URL(`./testdata/${file}`, import.meta.url), 'utf8');

const SEARCH = 'https://www.google.com/search?q=running+shoes&hl=en';
const SORRY = 'https://www.google.com/sorry/index?continue=x';
const next = (start: number): string => `https://www.google.com/search?q=running+shoes&start=${start}&sa=N&ved=token`;

interface Expected {
  file: string;
  url: string;
  status?: number;
  kind: SerpKind;
  start: number;
  /** [shownUrl, host, title] of every numbered item, in order. */
  items: [string, string | null, string][];
  resultTitleCount: number;
  nextPageHref: string | null;
  correctedQuery?: string;
  extensionActive?: boolean;
}

const none = { start: 0, items: [], resultTitleCount: 0, nextPageHref: null };

const PAGES: Expected[] = [
  {
    file: 'results-page1.html',
    url: SEARCH,
    kind: 'results',
    start: 0,
    items: [
      ['https://www.myexample.com › running', 'myexample.com', 'Look-alike Shoes'],
      ['https://www.other.test › shoes › road', 'other.test', 'Other Road Shoes'],
      ['https://shop.example.com › shoes › trail', 'shop.example.com', 'Example Trail Shoes'],
      ['YouTube · Shoe Channel', null, 'A result without a host'],
      ['https://www.direct.test/a/full/path?x=1', 'direct.test', 'Direct link result'],
      ['1.2K+ followers', null, 'Redirector link result'],
      ['https://www.Bücher.test › laufschuhe', 'xn--bcher-kva.test', 'Bücher Laufschuhe'],
    ],
    resultTitleCount: 8, // the seven numbered results and the video
    nextPageHref: next(10),
    correctedQuery: 'running shoes',
  },
  {
    file: 'results-page2.html',
    url: `${SEARCH}&start=10`,
    kind: 'results',
    start: 10,
    items: [
      ['https://www.alpha.test › one', 'alpha.test', 'Alpha'],
      ['https://www.beta.test › two', 'beta.test', 'Beta'],
      ['https://www.example.com › shoes', 'example.com', 'Example Shoes'],
    ],
    resultTitleCount: 3,
    nextPageHref: next(20),
    extensionActive: true,
  },
  {
    file: 'sitelinks.html',
    url: SEARCH,
    kind: 'results',
    start: 0,
    items: [
      ['https://www.example.com › en', 'example.com', 'Example Home'],
      ['https://en.example.com › wiki', 'en.example.com', 'Example Wiki'],
      ['example.org', 'example.org', 'Example without a scheme'],
    ],
    resultTitleCount: 3, // sitelink headings are not inside a title link's <a h3>
    nextPageHref: null,
  },
  { ...none, file: 'layout-change.html', url: SEARCH, kind: 'results', resultTitleCount: 4, nextPageHref: next(10) },
  { ...none, file: 'no-results.html', url: SEARCH, kind: 'no-results' },
  { ...none, file: 'unreadable.html', url: SEARCH, kind: 'unexpected' },
  { ...none, file: 'captcha.html', url: SORRY, kind: 'captcha' },
  { ...none, file: 'hard-block.html', url: SORRY, status: 429, kind: 'hard-block' },
  { ...none, file: 'consent.html', url: 'https://consent.google.com/ml?continue=x', kind: 'consent' },
  {
    file: 'consent-dialog.html',
    url: SEARCH,
    kind: 'consent',
    start: 0,
    items: [['https://www.alpha.test', 'alpha.test', 'Alpha']],
    resultTitleCount: 1,
    nextPageHref: null,
  },
  { ...none, file: 'home.html', url: 'https://www.google.com/', kind: 'unexpected' },
];

describe('static checks (no browser)', () => {
  for (const source of [SERP_ANALYSE_SOURCE, SERP_DECORATE_SOURCE]) {
    test(`${source.slice(0, source.indexOf('('))} is a function expression that parses as plain JavaScript`, () => {
      assert.equal(typeof new Function(`return (${source});`)(), 'function');
      assert.doesNotMatch(source, /\b(?:import|require|__name)\b/);
    });
  }

  for (const expected of PAGES) {
    test(`${expected.file} holds the markup its expectations describe`, () => {
      const text = html(expected.file);
      assert.equal(text.match(/jscontroller="SC7lYd"/g)?.length ?? 0, expected.items.length);
      assert.equal(text.includes('id="pnnext"'), expected.nextPageHref !== null);
      assert.equal(text.includes('id="fprsl"'), expected.correctedQuery !== undefined);
    });
  }
});

/** What an esbuild release bundle with minification would send to the page. */
async function minified(file: string, name: string): Promise<string> {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(file, import.meta.url))],
    bundle: true,
    minify: true,
    format: 'esm',
    write: false,
    logLevel: 'silent',
  });
  const bundle = Buffer.from(outputFiles[0]!.contents).toString('base64');
  return (await import(`data:text/javascript;base64,${bundle}`))[name];
}

const chrome = process.env['RANKCHECK_TEST_CHROME'];
const skip = chrome ? false : 'RANKCHECK_TEST_CHROME is not set: browser tests skipped';

describe('page scripts in headless Chrome', { skip }, () => {
  let browser: Browser;
  let page: Page;
  let served: { url: string; status: number; body: string };

  before(async () => {
    browser = await puppeteer.launch({
      executablePath: chrome!,
      headless: true,
      // A cold start on a loaded CI runner can take far longer than Puppeteer's 30 s default.
      timeout: 120_000,
      // No name resolves, whatever the interception misses.
      args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking', '--no-first-run'],
    });
    page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 900 });
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame() && request.url() === served.url) {
        void request.respond({ status: served.status, contentType: 'text/html; charset=utf-8', body: served.body });
      } else {
        void request.abort();
      }
    });
  });

  after(async () => {
    await browser?.close();
  });

  const open = async (file: string, url = SEARCH, status = 200, body = html(file)): Promise<void> => {
    served = { url, status, body };
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  };
  // The way BrowserSession sends the sources: an expression for Runtime.evaluate.
  const run = async <T>(source: string, argument: object): Promise<T> =>
    (await page.evaluate(`(${source})(${JSON.stringify(argument)})`)) as T;
  const analyse = (opts: Partial<SerpPageScriptOptions> = {}): Promise<SerpAnalysis> =>
    run<SerpAnalysis>(SERP_ANALYSE_SOURCE, { ...OPTIONS, ...opts });
  const decorate = (d: Partial<Decoration>): Promise<void> =>
    run(SERP_DECORATE_SOURCE, { highlightIndex: null, banner: null, fallbackNumbers: null, ...d });

  for (const expected of PAGES) {
    test(`analyses ${expected.file}`, async () => {
      await open(expected.file, expected.url, expected.status);
      const { items, ...analysis } = await analyse();
      assert.deepEqual(analysis, {
        kind: expected.kind,
        start: expected.start,
        resultTitleCount: expected.resultTitleCount,
        extensionActive: expected.extensionActive ?? false,
        nextPageHref: expected.nextPageHref,
        correctedQuery: expected.correctedQuery ?? null,
      });
      assert.deepEqual(
        items.map((item) => [item.shownUrl, item.host, item.title]),
        expected.items,
      );
      items.forEach((item, index) => {
        assert.equal(item.index, index);
        assert.equal(item.builtinRank, expected.start + index + 1);
        assert.ok(item.text.includes(item.title));
      });
    });
  }

  test('reads the extension numbers and highlight', async () => {
    await open('results-page2.html', `${SEARCH}&start=10`);
    const { items } = await analyse();
    const read = (item: SerpItem) => [item.extensionRank, item.extensionHighlighted];
    assert.deepEqual(items.map(read), [
      [11, false],
      [12, false],
      [13, true],
    ]);
    assert.equal(matchTarget(items, 'example.com', 'host')?.builtinRank, 13);
  });

  test('finds the first matching result on page 1, past a look-alike', async () => {
    await open('results-page1.html');
    const { items } = await analyse();
    assert.deepEqual(
      items.map((item) => item.extensionRank),
      items.map(() => null),
    );
    assert.equal(matchTarget(items, 'example.com', 'host')?.builtinRank, 3);
    assert.equal(matchTarget(items, 'example.com', 'host-exact'), null);
    assert.equal(matchTarget(items, 'example.com', 'extension-text')?.builtinRank, 1);
    assert.equal(matchTarget(items, 'bücher.test', 'host')?.builtinRank, 7);
  });

  test('follows the configured selectors and start parameter', async () => {
    await open('layout-change.html', `${SEARCH}&offset=20`);
    const analysis = await analyse({
      resultSelector: 'div[jscontroller="NewName"]',
      startParam: 'offset',
      nextLinkSelector: '#absent',
    });
    assert.deepEqual(
      analysis.items.map((item) => item.builtinRank),
      [21, 22, 23, 24],
    );
    assert.equal(analysis.nextPageHref, null);
  });

  test('trims the text of a long result to 2000 characters', async () => {
    const body = `<div id="rso"><div jscontroller="SC7lYd">${'word '.repeat(1000)}</div></div>`;
    await open('', SEARCH, 200, body);
    const [item] = (await analyse()).items;
    assert.equal(item?.text.length, 2000);
    assert.equal(item.shownUrl, '');
    assert.equal(item.host, null);
  });

  test('a minified bundle of the scripts still runs in the page', async () => {
    await open('results-page1.html');
    const source = await minified('./analyse.page.ts', 'SERP_ANALYSE_SOURCE');
    assert.deepEqual(await run(source, OPTIONS), await analyse());
    await run(await minified('./decorate.page.ts', 'SERP_DECORATE_SOURCE'), {
      highlightIndex: 0,
      banner: 'proof',
      fallbackNumbers: null,
    });
    assert.equal(await page.$eval('[data-rankcheck-decoration="banner"]', (el) => el.textContent), 'proof');
  });

  const outlines = () =>
    page.$$eval('div[jscontroller="SC7lYd"]', (els) => els.map((el) => getComputedStyle(el).outlineStyle));
  const layout = () =>
    page.evaluate(() => {
      // Numbers only: a DOMRect itself does not survive the trip back from the page.
      const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
      const banner = box('[data-rankcheck-decoration="banner"]');
      return {
        bannerTop: banner?.top ?? null,
        bannerHeight: banner?.height ?? 0,
        header: box('#searchform')!.top,
        results: box('#rso')!.top,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });

  test('outlines the highlighted result and puts the banner above the page', async () => {
    await open('results-page1.html');
    await analyse();
    const plain = await layout();
    await decorate({ highlightIndex: 2, banner: 'row 42 · "running shoes" · page 1 · <b>found at 3</b>' });

    assert.deepEqual(await outlines(), ['none', 'none', 'solid', 'none', 'none', 'none', 'none']);
    const decorated = await layout();
    assert.equal(decorated.bannerTop, 0);
    assert.ok(decorated.bannerHeight > 0);
    // The whole page, the absolutely positioned search box included, moves down by the banner's height.
    assert.equal(decorated.header, plain.header + decorated.bannerHeight);
    assert.equal(decorated.results, plain.results + decorated.bannerHeight);
    assert.equal(decorated.scrollWidth, plain.scrollWidth);
    assert.equal(
      await page.$eval('[data-rankcheck-decoration="banner"]', (el) => el.textContent),
      'row 42 · "running shoes" · page 1 · <b>found at 3</b>',
    );

    await decorate({});
    assert.deepEqual(
      await outlines(),
      Array.from({ length: 7 }, () => 'none'),
    );
    assert.deepEqual(await layout(), plain);
  });

  test('draws labelled fallback numbers, which analyse does not take for the extension', async () => {
    await open(
      'results-page2.html',
      `${SEARCH}&start=10`,
      200,
      html('results-page2.html').replace(/data-rank="\d+"/g, ''),
    );
    const label = 'numbers by rankcheck, extension not loaded';
    const decoration = {
      highlightIndex: 2,
      banner: 'proof',
      fallbackNumbers: { resultSelector: OPTIONS.resultSelector, start: 10, label },
    };
    // Without a preceding analyse, the highlight falls back to the fallback numbers' selector.
    await decorate(decoration);
    await decorate(decoration); // replaces, does not stack

    const badges = await page.$$eval('[data-rankcheck-decoration="number"]', (els) =>
      els.map((el) => {
        const item = el.parentElement!.getBoundingClientRect();
        const badge = el.getBoundingClientRect();
        return { text: el.textContent, left: badge.left < item.left, top: Math.abs(badge.top - item.top) < 8 };
      }),
    );
    assert.deepEqual(
      badges,
      ['11', '12', '13'].map((text) => ({ text, left: true, top: true })),
    );
    assert.deepEqual(await outlines(), ['none', 'none', 'solid']);
    assert.equal(await page.$$eval('[data-rankcheck-decoration="banner"]', (els) => els.length), 1);
    assert.equal(await page.$eval('[data-rankcheck-decoration="banner"]', (el) => el.textContent), `proof\n${label}`);

    const analysis = await analyse();
    assert.equal(analysis.extensionActive, false);
    assert.deepEqual(
      analysis.items.map((item) => [item.extensionRank, item.title]),
      [
        [null, 'Alpha'],
        [null, 'Beta'],
        [null, 'Example Shoes'],
      ],
    );
  });

  test('a missing highlight target is ignored', async () => {
    await open('no-results.html');
    await analyse();
    await decorate({ highlightIndex: 4 });
    assert.equal(await page.$('[data-rankcheck-decoration]'), null);
  });
});
